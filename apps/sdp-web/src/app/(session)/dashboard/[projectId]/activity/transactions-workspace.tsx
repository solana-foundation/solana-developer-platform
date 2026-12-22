"use client";

import type {
  PaymentTransactionKind,
  UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { Button } from "@sdp/ui/button";
import { FilterMenu } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar, RowsPerPageSelect } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { XIcon } from "lucide-react";
import Link from "next/link";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { unstable_serialize, useSWRConfig } from "swr";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { TransactionsResultsSkeleton } from "@/app/(session)/dashboard/[projectId]/payments/payments-route-skeletons";
import { DashboardHeaderAction } from "@/components/dashboard-header";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { ACTIVITY_HREF, TRANSACTIONS_EXPORT_HREF } from "@/lib/payments-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { ActivityScopePicker } from "./activity-scope";
import { isUpdatingDeposits, useDepositSyncSWR } from "./deposit-sync-watch";
import { useTransactionFilterSections } from "./transaction-filter-sections";
import { TransactionContext } from "./transaction-filters-context";
import {
  fetchTransactionsPageFromDashboard,
  type TransactionsPageResult,
  transactionsApiQuery,
} from "./transactions-page.data";
import {
  DEFAULT_TRANSACTION_PAGE_SIZE,
  serializeTransactionFilters,
  TRANSACTION_PAGE_SIZES,
  type TransactionFilters,
  toTransactionUrlUpdates,
} from "./transactions-query";
import { TransactionsResults } from "./transactions-results";

export interface TransactionWalletOption {
  id: string;
  label: string | null;
  publicKey: string;
}

export interface TransactionCounterpartyOption {
  id: string;
  name: string;
}

/** The two ends of the Date filter's range, as transaction query keys. */
function TransactionSearch({
  initialValue,
  onCommit,
}: {
  initialValue: string;
  onCommit: (value: string) => void;
}) {
  const t = useTranslations();
  const [value, setValue] = useState(initialValue);
  return (
    <SearchInput
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onCommit(value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        onCommit(value);
      }}
      clear={{
        label: t("DashboardPayments.transactions.clearSearch"),
        onClear: () => {
          setValue("");
          onCommit("");
        },
      }}
      placeholder={t("DashboardPayments.transactions.searchIdOrSignature")}
      aria-label={t("DashboardPayments.transactions.searchTransactions")}
      className="min-w-0 flex-1 sm:w-56 sm:flex-none"
    />
  );
}

/**
 * The page `filters` name, seeded with the server's read while they are the ones it was read
 * for. The first page reads again while SDP is still recording deposits, so one that lands shows
 * up and the notice clears when the update ends; a later page keeps its place.
 *
 * Home's Recent activity shares the ten-row key, and SWR prefers a cached page over the server's
 * newer one, so the server's page is written over a key already cached at mount, before paint.
 * A write, not a read again: a read within SWR's dedupe window would reuse Home's request.
 * `ownRows` says whether `data` is this query's page rather than the previous query's, kept on
 * screen while this one loads.
 */
function useTransactionsPage(
  filters: TransactionFilters,
  initialFilters: TransactionFilters,
  initialResult: TransactionsPageResult | undefined
) {
  const [initialQuery] = useState(() => transactionsApiQuery(initialFilters));
  const apiQuery = transactionsApiQuery(filters);
  const firstPage = filters.cursor === undefined;
  const key = paymentsQueryKeys.transactions({ query: apiQuery });
  const { cache, mutate } = useSWRConfig();
  const cached = () => cache.get(unstable_serialize(key))?.data !== undefined;
  const seeded = apiQuery === initialQuery && initialResult !== undefined;
  // Fixed at mount: the server's page goes in the cache, over any page an earlier view read,
  // so coming back to it from page 2 shows it even when that read fails (fallbackData alone
  // would lose to keepPreviousData's page 2).
  const [mountSeed] = useState(() => (seeded ? { key, page: initialResult } : null));
  useLayoutEffect(() => {
    if (mountSeed) void mutate(mountSeed.key, mountSeed.page, { revalidate: false });
  }, [mountSeed, mutate]);
  const page = useDepositSyncSWR<TransactionsPageResult>(
    key,
    () => fetchTransactionsPageFromDashboard(apiQuery),
    0,
    {
      fallbackData: apiQuery === initialQuery ? initialResult : undefined,
      // A page the server read is shown as read; one it did not is read here.
      revalidateOnMount: initialResult === undefined,
      keepPreviousData: true,
      revalidateOnFocus: false,
    },
    firstPage
  );
  // Keep the pager mounted while navigating within a scope. A second query
  // can start before the new scope answers, so track the last page with its
  // own rows, not the last requested scope.
  const scope = filters.scope ?? "organization";
  const ownRows = cached() || (seeded && page.data === initialResult);
  const [rowsScope, setRowsScope] = useState(scope);
  if (ownRows && rowsScope !== scope) setRowsScope(scope);
  return {
    data: rowsScope === scope ? page.data : undefined,
    error: page.error,
    isValidating: page.isValidating,
    firstPage,
    ownRows,
  };
}

export function TransactionsWorkspace({
  initialFilters,
  initialResult,
  issuedTokensByMint,
  wallets,
  counterparties,
  modules,
  paymentKinds,
  lockedModule,
}: {
  initialFilters: TransactionFilters;
  /** The first page as the server read it; without one, the workspace reads it. */
  initialResult?: TransactionsPageResult;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  wallets: readonly TransactionWalletOption[];
  counterparties: readonly TransactionCounterpartyOption[];
  /** The modules the dashboard shows (`enabledTransactionModules`); the Type filter offers only these. */
  modules: readonly UnifiedTransactionModule[];
  /** The Payments kinds this deployment can record (`enabledPaymentTransactionKinds`). */
  paymentKinds: readonly PaymentTransactionKind[];
  /** One module's activity (Payments' Activity tab): every read and filter keeps to it. */
  lockedModule?: UnifiedTransactionModule;
}) {
  const t = useTranslations();
  const projectHref = useProjectHref();
  const [filters, setFilters] = useState(initialFilters);

  const navigate = useCallback(
    (requested: TransactionFilters) => {
      const next = lockedModule === undefined ? requested : { ...requested, module: lockedModule };
      setFilters(next);
      replaceDashboardSearchParams(toTransactionUrlUpdates(next));
    },
    [lockedModule]
  );
  const update = useCallback(
    (changes: Partial<TransactionFilters>) =>
      navigate({ ...filters, ...changes, cursor: undefined, cursors: [] }),
    [filters, navigate]
  );

  const { data, error, isValidating, firstPage, ownRows } = useTransactionsPage(
    filters,
    initialFilters,
    initialResult
  );

  const commitSearch = (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length >= 3) update({ search: trimmed });
    else if (trimmed.length === 0) update({ search: undefined });
  };
  const contextValue = useMemo(
    () => ({ filters, pending: isValidating, navigate, update }),
    [filters, isValidating, navigate, update]
  );

  const counterpartyNames = useMemo(
    () => new Map(counterparties.map((counterparty) => [counterparty.id, counterparty.name])),
    [counterparties]
  );
  const { sections, activeChips } = useTransactionFilterSections({
    filters,
    update,
    issuedTokensByMint,
    wallets,
    counterparties,
    counterpartyNames,
    modules,
    paymentKinds,
    lockedModule,
  });
  const showScope = !lockedModule && modules.includes("earn");
  const searchValue = filters.search === undefined ? "" : filters.search;

  return (
    <TransactionContext.Provider value={contextValue}>
      <DashboardWorkspaceOverviewPanel className="flex flex-col gap-5" aria-busy={isValidating}>
        {showScope && (
          <ActivityScopePicker
            value={filters.scope ?? "organization"}
            onChange={(scope) => update({ scope: scope === "organization" ? undefined : scope })}
          />
        )}
        <ListToolbar
          filters={
            <FilterMenu
              label={t("Shared.SharedComponents.filter")}
              searchPlaceholder={t("Shared.SharedComponents.filterBy")}
              sections={sections}
            />
          }
        >
          <RowsPerPageSelect
            value={filters.pageSize ?? DEFAULT_TRANSACTION_PAGE_SIZE}
            sizes={TRANSACTION_PAGE_SIZES}
            onChange={(pageSize) => update({ pageSize })}
          />
          <TransactionSearch key={searchValue} initialValue={searchValue} onCommit={commitSearch} />
          {lockedModule === undefined ? null : (
            <>
              <DashboardHeaderAction
                action={{
                  label: t("DashboardPayments.transactions.downloadCsv"),
                  href: TRANSACTIONS_EXPORT_HREF,
                  icon: "download",
                  variant: "outline",
                  withCurrentQuery: true,
                  download: true,
                }}
                search={serializeTransactionFilters(filters).toString()}
              />
              <Button asChild variant="outline" size="sm" className="shrink-0">
                <Link href={projectHref(ACTIVITY_HREF)}>
                  {t("Shared.dashboardShell.viewAllActivity")}
                </Link>
              </Button>
            </>
          )}
        </ListToolbar>
        {activeChips.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {activeChips.map((chip) => (
              <span
                key={chip.id}
                className="inline-flex h-7 items-center gap-1.5 rounded-control bg-fill-subtle pr-1 pl-2.5 text-meta text-secondary"
              >
                {chip.label}: <span className="text-primary">{chip.value}</span>
                <button
                  type="button"
                  aria-label={t("Shared.SharedComponents.clearFilter", { filter: chip.label })}
                  onClick={chip.clear}
                  className="rounded-control-inner p-0.5 text-tertiary hover:bg-fill hover:text-primary"
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {/* A failed refresh keeps this query's rows with a warning; the empty error state is
            for a query with no page to show. */}
        {error !== undefined && (data === undefined || !ownRows) ? (
          <ListEmptyState
            message={t("DashboardPayments.transactions.loadFailed")}
            description={error.message}
          />
        ) : data === undefined ? (
          <TransactionsResultsSkeleton />
        ) : (
          <>
            {error !== undefined ? (
              <p className="text-meta text-error" role="status">
                {t("DashboardPayments.transactions.refreshFailed")}
              </p>
            ) : null}
            <TransactionsResults
              showModule={lockedModule === undefined}
              result={data}
              issuedTokensByMint={issuedTokensByMint}
              counterpartyNames={counterpartyNames}
              updating={firstPage && isUpdatingDeposits(data)}
            />
          </>
        )}
      </DashboardWorkspaceOverviewPanel>
    </TransactionContext.Provider>
  );
}
