"use client";

import {
  type PaymentTransactionKind,
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_STATUSES,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { FilterMenu, FilterMenuOptions, type FilterMenuSection } from "@sdp/ui/filter-menu";
import { ListToolbar, RowsPerPageSelect } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { XIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { TransactionsResultsSkeleton } from "@/app/(session)/dashboard/[projectId]/payments/payments-route-skeletons";
import {
  ReadLoadFailed,
  ReadRefreshControl,
  ReadRefreshFailed,
} from "@/components/dashboard-read-status";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { useSolanaCluster } from "@/lib/use-solana-cluster";
import { TransactionContext } from "./transaction-filters-context";
import {
  fetchTransactionsPageFromDashboard,
  type TransactionsPageRead,
  type TransactionsPageResult,
  transactionsApiQuery,
} from "./transactions-page.data";
import {
  DEFAULT_TRANSACTION_PAGE_SIZE,
  parseTransactionModule,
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
const DATE_BOUNDS = ["from", "to"] as const;

/** "module:kind" for one kind, "module:" for every kind in a module. */
function typeOptionValue(filters: Pick<TransactionFilters, "module" | "kind">) {
  return filters.module === undefined ? undefined : `${filters.module}:${filters.kind ?? ""}`;
}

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
 * What the list shows for the query in the URL. The read keeps an earlier query's rows while
 * the next query loads (`switching`); a next query that fails before answering is its own
 * `error`, never a refresh error over another query's rows.
 */
type TransactionsListView =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "switching"; page: TransactionsPageResult }
  | {
      status: "ready";
      page: TransactionsPageResult;
      readAt: number;
      refreshError: Error | null;
    };

function transactionsListView(
  read: DashboardRead<TransactionsPageRead>,
  query: string
): TransactionsListView {
  switch (read.status) {
    case "loading":
      return { status: "loading" };
    case "error":
      return { status: "error", error: read.error };
    case "ready":
      if (read.data.query === query) {
        return {
          status: "ready",
          page: read.data.page,
          readAt: read.readAt,
          refreshError: read.refreshError,
        };
      }
      return read.refreshError
        ? { status: "error", error: read.refreshError }
        : { status: "switching", page: read.data.page };
    default:
      return read satisfies never;
  }
}

function TransactionsListBody({
  view,
  validating,
  onRetry,
  issuedTokensByMint,
  counterpartyNames,
}: {
  view: TransactionsListView;
  validating: boolean;
  onRetry: () => void;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  counterpartyNames: ReadonlyMap<string, string>;
}) {
  const t = useTranslations();
  switch (view.status) {
    case "loading":
      return <TransactionsResultsSkeleton />;
    case "error":
      return (
        <ReadLoadFailed
          message={t("DashboardPayments.transactions.loadFailed")}
          validating={validating}
          onRetry={onRetry}
        />
      );
    case "switching":
      return (
        <TransactionsResults
          result={view.page}
          issuedTokensByMint={issuedTokensByMint}
          counterpartyNames={counterpartyNames}
        />
      );
    case "ready":
      return (
        <>
          {view.refreshError ? <ReadRefreshFailed readAt={view.readAt} /> : null}
          <TransactionsResults
            result={view.page}
            issuedTokensByMint={issuedTokensByMint}
            counterpartyNames={counterpartyNames}
          />
        </>
      );
    default:
      return view satisfies never;
  }
}

export function TransactionsWorkspace({
  initialFilters,
  issuedTokensByMint,
  wallets,
  counterparties,
  modules,
  paymentKinds,
}: {
  initialFilters: TransactionFilters;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  wallets: readonly TransactionWalletOption[];
  counterparties: readonly TransactionCounterpartyOption[];
  /** The modules the dashboard shows (`enabledTransactionModules`); the Type filter offers only these. */
  modules: readonly UnifiedTransactionModule[];
  /** The Payments kinds this deployment can record (`enabledPaymentTransactionKinds`). */
  paymentKinds: readonly PaymentTransactionKind[];
}) {
  const t = useTranslations();
  const cluster = useSolanaCluster();
  const [filters, setFilters] = useState(initialFilters);

  const navigate = useCallback((next: TransactionFilters) => {
    setFilters(next);
    replaceDashboardSearchParams(toTransactionUrlUpdates(next));
  }, []);
  const update = useCallback(
    (changes: Partial<TransactionFilters>) =>
      navigate({ ...filters, ...changes, cursor: undefined, cursors: [] }),
    [filters, navigate]
  );

  const apiQuery = transactionsApiQuery(filters);
  // The next page or filter continues the same list: its rows stay until the new ones land.
  const read = useDashboardRead(
    paymentsQueryKeys.transactions({ query: apiQuery }),
    () => fetchTransactionsPageFromDashboard(apiQuery),
    { keepPreviousData: true }
  );
  const view = transactionsListView(read, apiQuery);
  const pending = view.status === "switching";

  const commitSearch = (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length >= 3) update({ search: trimmed });
    else if (trimmed.length === 0) update({ search: undefined });
  };
  const contextValue = useMemo(
    () => ({ filters, pending, navigate, update }),
    [filters, pending, navigate, update]
  );

  const counterpartyNames = useMemo(
    () => new Map(counterparties.map((counterparty) => [counterparty.id, counterparty.name])),
    [counterparties]
  );
  const walletOptions = wallets.map((wallet) => ({
    value: wallet.id,
    label: wallet.label ?? shortenAddress(wallet.publicKey),
  }));
  const tokenOptions = [
    ...Object.values(WELL_KNOWN_TOKENS).flatMap((token) => {
      const mint = token.mints[cluster as keyof typeof token.mints];
      return mint ? [{ value: mint.address, label: token.symbol }] : [];
    }),
    ...Object.values(issuedTokensByMint).map((token) => ({
      value: token.mintAddress,
      label: token.symbol,
    })),
  ];
  const moduleLabel = (module: UnifiedTransactionModule) =>
    t(`DashboardPayments.transactions.modules.${module}` as MessageKey);
  const typeOptions = modules.flatMap((module) => [
    { value: `${module}:`, label: moduleLabel(module) },
    ...(module === "payments"
      ? paymentKinds
      : UNIFIED_TRANSACTION_MODULE_CONTRACTS[module].kinds
    ).map((kind) => ({
      value: `${module}:${kind}`,
      label: `${moduleLabel(module)} · ${t(
        `DashboardPayments.transactions.kinds.${module}.${kind}` as MessageKey
      )}`,
    })),
  ]);
  const labelOf = (options: readonly { value: string; label: string }[], value?: string) =>
    value === undefined
      ? undefined
      : (options.find((option) => option.value === value)?.label ?? shortenAddress(value));
  const statusLabel = (status: string) =>
    t(`DashboardPayments.transactions.statuses.${status}` as MessageKey);
  const dateLabel =
    filters.from === undefined && filters.to === undefined
      ? undefined
      : `${filters.from ?? "…"} – ${filters.to ?? "…"}`;
  const anyLabel = t("Shared.SharedComponents.any");

  const sections: FilterMenuSection[] = [
    {
      id: "state",
      label: t("DashboardPayments.transactions.filterState"),
      value: filters.status === undefined ? undefined : statusLabel(filters.status),
      content: (
        <FilterMenuOptions
          value={filters.status}
          anyLabel={anyLabel}
          options={UNIFIED_TRANSACTION_STATUSES.map((status) => ({
            value: status,
            label: statusLabel(status),
          }))}
          onChange={(value) =>
            update({ status: UNIFIED_TRANSACTION_STATUSES.find((status) => status === value) })
          }
        />
      ),
    },
    {
      id: "type",
      label: t("DashboardPayments.transactions.filterType"),
      value: labelOf(typeOptions, typeOptionValue(filters)),
      content: (
        <FilterMenuOptions
          value={typeOptionValue(filters)}
          anyLabel={anyLabel}
          options={typeOptions}
          onChange={(value) => {
            const [module, kind] = (value ?? "").split(":");
            update({ module: parseTransactionModule(module, modules), kind: kind || undefined });
          }}
        />
      ),
    },
    {
      id: "wallet",
      label: t("DashboardPayments.transactions.filterWallet"),
      value: labelOf(walletOptions, filters.custodyWalletId),
      content: (
        <FilterMenuOptions
          value={filters.custodyWalletId}
          anyLabel={anyLabel}
          options={walletOptions}
          onChange={(value) => update({ custodyWalletId: value })}
        />
      ),
    },
    {
      id: "token",
      label: t("DashboardPayments.transactions.filterToken"),
      value: labelOf(tokenOptions, filters.token),
      content: (
        <FilterMenuOptions
          value={filters.token}
          anyLabel={anyLabel}
          options={tokenOptions}
          onChange={(value) => update({ token: value })}
        />
      ),
    },
    {
      id: "contact",
      label: t("DashboardPayments.transactions.filterContact"),
      value:
        filters.counterpartyId === undefined
          ? undefined
          : (counterpartyNames.get(filters.counterpartyId) ??
            shortenAddress(filters.counterpartyId)),
      content: (
        <FilterMenuOptions
          value={filters.counterpartyId}
          anyLabel={anyLabel}
          options={counterparties.map((counterparty) => ({
            value: counterparty.id,
            label: counterparty.name,
          }))}
          onChange={(value) => update({ counterpartyId: value })}
        />
      ),
    },
    {
      id: "date",
      label: t("DashboardPayments.transactions.filterDate"),
      value: dateLabel,
      content: (
        // Native date fields rather than a calendar popover: a popover inside a menu fights
        // the menu for focus. Keydowns stay here so typing a date does not trigger typeahead.
        // biome-ignore lint/a11y/noStaticElementInteractions: Only stops keydown propagation to the menu.
        <div className="grid gap-3 p-2" onKeyDown={(event) => event.stopPropagation()}>
          {DATE_BOUNDS.map((bound) => (
            <label key={bound} className="grid gap-1 text-meta text-secondary">
              {t(
                bound === "from"
                  ? "DashboardPayments.transactions.fromDate"
                  : "DashboardPayments.transactions.toDate"
              )}
              <input
                type="date"
                value={filters[bound] ?? ""}
                onChange={(event) => update({ [bound]: event.currentTarget.value || undefined })}
                className="h-9 border-b border-border-default bg-transparent text-body text-primary outline-none focus:border-primary dark:[color-scheme:dark]"
              />
            </label>
          ))}
        </div>
      ),
    },
  ];

  const activeChips = sections.flatMap((section) =>
    section.value === undefined
      ? []
      : [
          {
            id: section.id,
            label: section.label,
            value: section.value,
            clear: () =>
              update(
                section.id === "state"
                  ? { status: undefined }
                  : section.id === "type"
                    ? { module: undefined, kind: undefined }
                    : section.id === "wallet"
                      ? { custodyWalletId: undefined }
                      : section.id === "token"
                        ? { token: undefined }
                        : section.id === "contact"
                          ? { counterpartyId: undefined }
                          : { from: undefined, to: undefined }
              ),
          },
        ]
  );
  const searchValue = filters.search === undefined ? "" : filters.search;

  return (
    <TransactionContext.Provider value={contextValue}>
      <DashboardWorkspaceOverviewPanel className="flex flex-col gap-5" aria-busy={pending}>
        <ListToolbar
          filters={
            <FilterMenu
              label={t("Shared.SharedComponents.filter")}
              searchPlaceholder={t("Shared.SharedComponents.filterBy")}
              sections={sections}
            />
          }
        >
          <ReadRefreshControl
            validating={read.validating}
            readAt={read.status === "ready" ? read.readAt : null}
            onRefresh={read.refresh}
          />
          <RowsPerPageSelect
            value={filters.pageSize ?? DEFAULT_TRANSACTION_PAGE_SIZE}
            sizes={TRANSACTION_PAGE_SIZES}
            onChange={(pageSize) => update({ pageSize })}
          />
          <TransactionSearch key={searchValue} initialValue={searchValue} onCommit={commitSearch} />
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
        <TransactionsListBody
          view={view}
          validating={read.validating}
          onRetry={read.refresh}
          issuedTokensByMint={issuedTokensByMint}
          counterpartyNames={counterpartyNames}
        />
      </DashboardWorkspaceOverviewPanel>
    </TransactionContext.Provider>
  );
}
