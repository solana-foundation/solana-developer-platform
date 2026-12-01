"use client";

import type { PaymentRequestLink, PaymentRequestStatus } from "@sdp/types/payments";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableRow } from "@solana/design-system/table";
import { CopyIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { CounterpartyMenuLoading } from "@/app/(session)/dashboard/[projectId]/payments/counterparty-menu-loading";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import {
  formatDateTime,
  formatDecimalAmount,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import { PAYMENTS_TABLE_CELL } from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { PaymentsTableHeader } from "@/app/(session)/dashboard/[projectId]/payments/payments-table-header";
import { ReadLoadFailed, ReadRefreshFailed } from "@/components/dashboard-read-status";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { ReadOnlyEmptyNote } from "@/components/read-only-empty-note";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { copyPendingText } from "@/lib/copy-pending-text";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import type { DashboardRead } from "@/lib/dashboard-read";
import {
  PAYMENT_REQUEST_NEW_HREF,
  PAYMENT_REQUESTS_HREF,
  paymentRequestHref,
} from "@/lib/payments-routes";
import { useProjectHref, useProjectId } from "@/lib/use-dashboard-project";
import { REQUEST_STATUS_TONE, REQUEST_STATUS_TRANSLATION_KEYS } from "./payment-request-status";
import {
  deriveTokenOptions,
  PAYMENT_REQUESTS_LIST_DEFAULT_PAGE_SIZE,
  type PaymentRequestListRow,
  type PaymentRequestsListPage,
  type PaymentRequestsListState,
  paymentRequestMatchesSearch,
} from "./payment-requests-page.data";
import { usePaymentRequestsList } from "./use-payment-requests-list";

function StatusBadge({
  status,
  className = "text-body",
}: {
  status: PaymentRequestStatus;
  className?: string;
}) {
  const t = useTranslations();
  return (
    <StatusText tone={REQUEST_STATUS_TONE[status]} className={className}>
      {t(REQUEST_STATUS_TRANSLATION_KEYS[status])}
    </StatusText>
  );
}

const REQUEST_STATUSES = Object.keys(REQUEST_STATUS_TRANSLATION_KEYS) as PaymentRequestStatus[];

/** The list's rows: status, amount, where to, when, and a copy of the link. */
function PaymentRequestsTable({
  rows,
  locale,
  amountLabel,
  onSelect,
  onCopyLink,
}: {
  rows: readonly PaymentRequestListRow[];
  locale: string;
  amountLabel: (request: PaymentRequestListRow) => string;
  onSelect: (request: PaymentRequestListRow) => void;
  /** Null for a read-only member: the link read needs a role that manages payment requests. */
  onCopyLink: ((request: PaymentRequestListRow) => void) | null;
}) {
  const t = useTranslations();
  const timeZone = useTimeZone();
  return (
    <div className="overflow-x-auto -mx-3">
      <Table className="min-w-[760px] rounded-none border-0">
        <PaymentsTableHeader
          columns={[
            { id: "status", label: t("DashboardPayments.status") },
            {
              id: "amount",
              label: t("DashboardPayments.requests.amount"),
              className: "text-right",
            },
            { id: "to", label: t("DashboardPayments.requests.to") },
            { id: "created", label: t("DashboardPayments.recurring.created") },
            ...(onCopyLink
              ? [
                  {
                    id: "copy",
                    label: <span className="sr-only">{t("Shared.SharedComponents.copyLink")}</span>,
                    className: "w-px",
                  },
                ]
              : []),
          ]}
        />
        <TableBody>
          {rows.map((request) => (
            <TableRow
              key={request.id}
              role="button"
              tabIndex={0}
              onClick={() => onSelect(request)}
              onKeyDown={(event: KeyboardEvent) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(request);
                }
              }}
              className="cursor-pointer"
            >
              <TableCell className={PAYMENTS_TABLE_CELL}>
                <StatusBadge status={request.status} className={PAYMENTS_TABLE_CELL} />
              </TableCell>
              <TableCell
                className={cn(
                  PAYMENTS_TABLE_CELL,
                  "text-right font-medium whitespace-nowrap text-primary tabular-nums"
                )}
              >
                {amountLabel(request)}
              </TableCell>
              <TableCell
                className={cn(PAYMENTS_TABLE_CELL, "whitespace-nowrap text-secondary tabular-nums")}
              >
                {shortenAddress(request.destinationAddress)}
              </TableCell>
              <TableCell
                className={cn(PAYMENTS_TABLE_CELL, "whitespace-nowrap text-secondary tabular-nums")}
              >
                {formatDateTime(request.createdAt, locale, timeZone)}
              </TableCell>
              {onCopyLink ? (
                <TableCell className="text-right whitespace-nowrap">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    iconLeft={<CopyIcon />}
                    onClick={(event) => {
                      event.stopPropagation();
                      onCopyLink(request);
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {t("Shared.SharedComponents.copyLink")}
                  </Button>
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** The search field, which searches once the user presses Enter, leaves it, or clears it. */
function PaymentRequestsSearch({
  initialValue,
  pending,
  onCommit,
}: {
  initialValue: string;
  pending: boolean;
  onCommit: (value: string) => void;
}) {
  const t = useTranslations();
  const [value, setValue] = useState(initialValue);
  return (
    <SearchInput
      value={value}
      pending={pending}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onCommit(value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        onCommit(value);
      }}
      clear={{
        label: t("DashboardPayments.requests.clearSearch"),
        onClear: () => {
          setValue("");
          onCommit("");
        },
      }}
      placeholder={t("DashboardPayments.requests.searchPlaceholder")}
      className="min-w-0 flex-1 sm:w-56 sm:flex-none"
    />
  );
}

/** A change to the list's URL; whatever is left out stays as it is. */
interface ListParamsUpdate {
  page?: number;
  pageSize?: number;
  status?: PaymentRequestStatus | null;
  search?: string;
}

function setOrDeleteParam(params: URLSearchParams, key: string, value: string | null) {
  if (value === null) {
    params.delete(key);
  } else {
    params.set(key, value);
  }
}

/**
 * The Requests list's URL after a change, leaving out whatever is at its default. Any change but
 * the page goes back to the first page.
 *
 * @param query - The list's current query string.
 * @param updates - What changes.
 * @param currentSearch - The search the list shows now.
 * @returns The new path, or `null` when only a search was given and it is the one shown.
 */
function listHrefAfter(
  query: string,
  updates: ListParamsUpdate,
  currentSearch: string | null
): string | null {
  const params = new URLSearchParams(query);
  if (updates.page !== undefined) {
    setOrDeleteParam(params, "page", updates.page === 1 ? null : String(updates.page));
  }
  if (updates.pageSize !== undefined) {
    params.delete("page");
    setOrDeleteParam(
      params,
      "pageSize",
      updates.pageSize === PAYMENT_REQUESTS_LIST_DEFAULT_PAGE_SIZE ? null : String(updates.pageSize)
    );
  }
  if (updates.status !== undefined) {
    params.delete("page");
    setOrDeleteParam(params, "status", updates.status);
  }
  if (updates.search !== undefined) {
    const search = updates.search.trim();
    if (search === (currentSearch ?? "")) return null;
    params.delete("page");
    setOrDeleteParam(params, "search", search === "" ? null : search);
  }
  const next = params.toString();
  return `${PAYMENT_REQUESTS_HREF}${next ? `?${next}` : ""}`;
}

/** The toolbar's filter menu, which filters the list by status. */
function PaymentRequestsStatusFilter({
  value,
  onChange,
}: {
  value: PaymentRequestStatus | null;
  onChange: (status: PaymentRequestStatus | null) => void;
}) {
  const t = useTranslations();
  return (
    <FilterMenu
      label={t("Shared.SharedComponents.filter")}
      searchPlaceholder={t("Shared.SharedComponents.filterBy")}
      sections={[
        {
          id: "status",
          label: t("DashboardPayments.status"),
          value: value === null ? undefined : t(REQUEST_STATUS_TRANSLATION_KEYS[value]),
          content: (
            <FilterMenuOptions
              value={value ?? undefined}
              anyLabel={t("Shared.SharedComponents.any")}
              options={REQUEST_STATUSES.map((status) => ({
                value: status,
                label: t(REQUEST_STATUS_TRANSLATION_KEYS[status]),
              }))}
              onChange={(next) =>
                onChange(REQUEST_STATUSES.find((status) => status === next) ?? null)
              }
            />
          ),
        },
      ]}
    />
  );
}

/**
 * The pager under the list, with which rows of how many it shows. With a count the list cannot
 * stand behind (an inexact total, or a search, which the API cannot count), it names the page
 * alone and offers the next while the API has one.
 */
function PaymentRequestsPagination({
  total,
  totalIsExact,
  hasNextPage,
  listState,
  pending,
  onPageChange,
}: {
  total: number;
  totalIsExact: boolean;
  hasNextPage: boolean;
  listState: PaymentRequestsListState;
  pending: boolean;
  onPageChange: (page: number) => void;
}) {
  const t = useTranslations();
  const { page, pageSize, search } = listState;
  // One page needs no pager, as the design's lists show none.
  if (!totalIsExact || search !== null) {
    if (page === 1 && !hasNextPage) return null;
    return (
      <ArrowPagination
        page={page}
        pageCount={hasNextPage ? page + 1 : page}
        onPageChange={onPageChange}
        disabled={pending}
        summary={t("DashboardPayments.requests.pageNumber", { page })}
      />
    );
  }
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // A saved link can name a page past the end, once requests are gone; that page keeps the
  // pager, its back arrow landing on the last page.
  if (page === 1 && pageCount === 1) return null;
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);
  return (
    <ArrowPagination
      page={page}
      pageCount={pageCount}
      onPageChange={(next) => onPageChange(Math.min(next, pageCount))}
      disabled={pending}
      // Past the end there are no rows to count: the pager names the page of how many.
      summary={
        page > pageCount
          ? undefined
          : t("DashboardPayments.requests.range", {
              from: rangeStart,
              to: rangeEnd,
              total,
            })
      }
    />
  );
}

/** A row's amount, by token symbol on the current cluster. */
function usePaymentRequestAmountLabel() {
  const locale = useLocale();
  const { sdpEnvironment } = useDashboardWorkspace();
  const tokenSymbolByMint = useMemo(
    () =>
      new Map(
        deriveTokenOptions(CLUSTER_BY_SDP_ENVIRONMENT[sdpEnvironment]).map((token) => [
          token.mintAddress,
          token.symbol,
        ])
      ),
    [sdpEnvironment]
  );
  return (request: PaymentRequestListRow) => {
    const symbol = tokenSymbolByMint.get(request.token);
    return `${formatDecimalAmount(request.amount, locale)} ${symbol ? symbol : shortenAddress(request.token)}`;
  };
}

/** The list could not be read: the panel says so, with a way to try again. */
function PaymentRequestsLoadFailed({
  validating,
  onRetry,
}: {
  validating: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations();
  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col gap-5">
      <ReadLoadFailed
        message={t("DashboardPayments.requests.loadFailed")}
        validating={validating}
        onRetry={onRetry}
      />
    </DashboardWorkspaceOverviewPanel>
  );
}

/**
 * The Requests list. The page, its size, the status filter and the search live in the URL. The
 * page, its size and the status are read through the list's key (see readPaymentRequestsPage);
 * the search is matched here against that page's rows, and stays in the URL as the user pages
 * on.
 */
export function PaymentRequestsWorkspace({ listState }: { listState: PaymentRequestsListState }) {
  const list = usePaymentRequestsList(listState);
  switch (list.status) {
    case "loading":
      return <CounterpartyMenuLoading overview="payment-requests" />;
    case "error":
      return <PaymentRequestsLoadFailed validating={list.validating} onRetry={list.refresh} />;
    case "ready":
      return <PaymentRequestsList read={list} listState={listState} />;
    default:
      return list satisfies never;
  }
}

function PaymentRequestsList({
  read,
  listState,
}: {
  read: Extract<DashboardRead<PaymentRequestsListPage>, { status: "ready" }>;
  listState: PaymentRequestsListState;
}) {
  const { rows: pageRows, total, totalIsExact, hasNextPage } = read.data;
  const t = useTranslations();
  const locale = useLocale();
  const amountLabel = usePaymentRequestAmountLabel();
  const router = useRouter();
  const projectHref = useProjectHref();
  const projectId = useProjectId();
  // The Project this list shows while it is mounted, so a link read that
  // answers after the dashboard moved elsewhere copies nothing.
  const copyScope = useRef({ projectId, mounted: true });
  useEffect(() => {
    copyScope.current = { projectId, mounted: true };
    return () => {
      copyScope.current = { projectId, mounted: false };
    };
  }, [projectId]);
  const canWrite = useDashboardWorkspace().dashboardAccess.capabilities.canWrite;
  const [isPending, startTransition] = useTransition();
  // TODO(api): send the search to GET /v1/payments/requests once it can search. The API lists
  // requests only by page and stored status, so until then the search matches the page the list
  // has read, by amount, token, destination and reference, and the pager carries it to
  // the other pages. Known limitation of the API, not of this list.
  const { search } = listState;
  const rows = useMemo(
    () =>
      search === null
        ? pageRows
        : pageRows.filter((request) => paymentRequestMatchesSearch(request, search)),
    [pageRows, search]
  );

  const applyListParams = (updates: ListParamsUpdate) => {
    const href = listHrefAfter(window.location.search, updates, listState.search);
    if (href === null) return;
    startTransition(() => router.replace(projectHref(href), { scroll: false }));
  };
  const listIsEmpty = total === 0 && listState.status === null && listState.search === null;

  const copyLink = (row: PaymentRequestListRow) => {
    // Reads never carry the pay link (APE-849); the link read returns it only to a
    // member whose role may manage payment requests.
    let refusal: string | null = null;
    let leftScope = false;
    const pressedIn = projectId;
    const link = dashboardFetch<{ data: PaymentRequestLink }>(
      `/api/dashboard/payments/requests/${encodeURIComponent(row.id)}/link`
    ).then((res) => {
      if (!copyScope.current.mounted || copyScope.current.projectId !== pressedIn) {
        leftScope = true;
        throw new Error("The dashboard left this Project while the link was read");
      }
      if (!res.ok) {
        refusal =
          res.status === 403 ? t("DashboardPayments.requests.paymentLinkNotPermitted") : res.error;
        throw new Error(refusal);
      }
      return `${window.location.origin}/pay/${res.data.data.publicToken}`;
    });
    void copyPendingText(link).then((copied) => {
      if (leftScope) return;
      if (copied) toast.success(t("DashboardPayments.requests.paymentLinkCopied"));
      else toast.error(refusal ?? t("DashboardPayments.requests.paymentLinkCopyFailed"));
    });
  };

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col gap-5">
      {listIsEmpty && read.refreshError ? <ReadRefreshFailed readAt={read.readAt} /> : null}
      {listIsEmpty ? (
        <ListEmptyState
          hidesPageAction={canWrite}
          message={t("DashboardPayments.requests.emptyTitle")}
          description={t("DashboardPayments.requests.emptyDescription")}
          action={
            canWrite ? (
              <Button asChild size="sm">
                <Link href={projectHref(PAYMENT_REQUEST_NEW_HREF)}>
                  {t("DashboardPayments.requests.newRequest")}
                </Link>
              </Button>
            ) : (
              <ReadOnlyEmptyNote />
            )
          }
        />
      ) : (
        <>
          {/* The design draws the search at the Filter button's 30px, its rule level with the
              button's bottom edge; the shared field defaults to the taller input. */}
          <ListToolbar
            className="[--input-height-lg:1.875rem]"
            filters={
              <PaymentRequestsStatusFilter
                value={listState.status}
                onChange={(status) => applyListParams({ status })}
              />
            }
          >
            <PaymentRequestsSearch
              key={listState.search ?? ""}
              initialValue={listState.search ?? ""}
              pending={isPending}
              onCommit={(search) => applyListParams({ search })}
            />
          </ListToolbar>
          {/* A refresh that fails keeps the rows last read, and says they may be behind. */}
          {read.refreshError ? <ReadRefreshFailed readAt={read.readAt} /> : null}
          {rows.length === 0 ? (
            <p className="py-12 text-center text-body text-tertiary">
              {t("DashboardPayments.requests.noMatches")}
            </p>
          ) : (
            <PaymentRequestsTable
              rows={rows}
              locale={locale}
              amountLabel={amountLabel}
              onSelect={(request) => router.push(projectHref(paymentRequestHref(request.id)))}
              onCopyLink={canWrite ? copyLink : null}
            />
          )}
          <PaymentRequestsPagination
            total={total}
            totalIsExact={totalIsExact}
            hasNextPage={hasNextPage}
            listState={listState}
            pending={isPending}
            onPageChange={(page) => applyListParams({ page })}
          />
        </>
      )}
    </DashboardWorkspaceOverviewPanel>
  );
}
