"use client";

import type { EarnCustomerView } from "@sdp/types/earn-core";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar, RowsPerPageSelect } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { CheckIcon, CircleAlertIcon, CopyIcon, type LucideIcon } from "lucide-react";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useCursorPagination } from "@/app/(session)/dashboard/[projectId]/activity/use-cursor-pagination";
import { CustomerWalletsSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";
import {
  RecordFacts,
  RecordLoadError,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useDashboardUrlState } from "@/lib/dashboard-url-state";
import {
  CUSTOMER_HOLDING_SEPARATOR,
  type CustomerHolding,
  type CustomerStrategyRow,
  type CustomerWalletRow,
  customerHoldingParts,
  customerWalletRow,
} from "./earn-customers-data";
import { useEarnCustomers } from "./earn-data";
import { EARN_TABLE } from "./earn-table-layout";
import {
  CUSTOMER_TABLE_FRAME,
  CUSTOMER_WALLET_COLUMNS,
  CUSTOMER_WALLET_ROW,
  CUSTOMER_WALLET_SEARCH,
  CUSTOMER_WALLET_TOOLBAR,
} from "./embedded-yield-layout";

/** The design's pages hold 25 rows; a longer list offers more a page. */
const WALLET_PAGE_SIZES = [25, 50, 100] as const;

/**
 * Where the toolbar's search shortens its placeholder: the shell's phone width, under 768px, where
 * the design shortens it too (`dashboard-header-tabs.tsx` reads the same query).
 */
const COMPACT_VIEWPORT = "(max-width: 767px)";

/**
 * The design sets every cell of the wallet table in full ink. `TableCell` defaults to
 * `text-text-high`, which this theme maps to the secondary ink, so each cell names its own.
 */
const WALLET_CELL = cn(PAYMENTS_TABLE_CELL, "text-primary");

/** How long a copy's check shows before the control reads Copy again. */
const COPIED_FOR_MS = 1500;

/** The latest press decides: its check clears on the copy timer, a failure stays until the next. */
type CopyStatus = "idle" | "copied" | "failed";

function copyFeedback(status: CopyStatus): { Icon: LucideIcon; label?: MessageKey } {
  switch (status) {
    case "idle":
      return { Icon: CopyIcon };
    case "copied":
      return { Icon: CheckIcon, label: "DashboardMarkets.customers.copied" };
    case "failed":
      return { Icon: CircleAlertIcon, label: "DashboardMarkets.customers.copyFailed" };
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled copy status: ${exhaustive}`);
    }
  }
}

/**
 * A customer wallet as the design cuts an address in a row, 4 and 4, with the 24px copy control
 * beside it for the whole address.
 */
export function CustomerWalletAddress({
  address,
  reference,
  className,
}: {
  address: string;
  reference: string | null;
  className?: string;
}) {
  const t = useTranslations();
  const { pushSearchParams } = useDashboardUrlState();
  const [status, setStatus] = useState<CopyStatus>("idle");
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);

  const { Icon, label } = copyFeedback(status);
  const feedback = label === undefined ? undefined : t(label);

  return (
    <span className={cn("flex min-w-[14ch] items-center gap-1", className)}>
      <button
        type="button"
        onClick={() => pushSearchParams({ customer: address })}
        className="min-w-[10ch] text-left tabular-nums decoration-border-strong hover:decoration-current"
        title={reference ? `${reference} (${address})` : address}
        aria-label={reference ? `${reference} (${address})` : address}
      >
        <span className="block truncate underline decoration-border-strong underline-offset-4 hover:decoration-current">
          {reference || truncateMiddle(address, 4, 4)}
        </span>
        {reference && (
          <span className="block truncate text-meta text-secondary">
            {truncateMiddle(address, 4, 4)}
          </span>
        )}
      </button>
      <Button
        aria-label={t("DashboardMarkets.customers.copyAddress", { address })}
        // The design-system button sizes itself inline from `--button-height-sm` (28px), which
        // outranks `icon-xs`'s `size-6`, so the design's 24px control sets the variable.
        className={cn(
          "shrink-0 text-tertiary [--button-height-sm:1.5rem]",
          status === "copied" && "text-success hover:text-success"
        )}
        onClick={async () => {
          window.clearTimeout(copiedTimer.current);
          try {
            await navigator.clipboard.writeText(address);
          } catch {
            setStatus("failed");
            return;
          }
          setStatus("copied");
          copiedTimer.current = window.setTimeout(() => setStatus("idle"), COPIED_FOR_MS);
        }}
        size="icon-xs"
        title={status === "failed" ? feedback : undefined}
        type="button"
        variant="ghost"
      >
        <Icon aria-hidden="true" className="size-3.5" />
      </Button>
      <span className="sr-only" role="status">
        {feedback}
      </span>
    </span>
  );
}

/**
 * What a row holds as the design writes it, each mint by its ticker; `Could not read` in the
 * quiet ink while a position in it is unread. `bareMint` leaves off a ticker the row above names.
 * A line breaks only between mints, so every amount stays whole.
 */
export function CustomerHoldingValue({
  holding,
  bareMint,
  className,
}: {
  holding: CustomerHolding;
  bareMint?: string;
  className?: string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (holding === undefined) {
    return (
      <span className={cn("text-tertiary", className)}>
        {t("DashboardMarkets.customers.couldNotRead")}
      </span>
    );
  }
  return (
    <span className={cn("tabular-nums", className)}>
      {customerHoldingParts(holding, locale, bareMint).map(({ key, text }, index) => (
        <Fragment key={key}>
          {index === 0 ? null : CUSTOMER_HOLDING_SEPARATOR}
          <span className="whitespace-nowrap">{text}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** Counts as the Customers rows word them: "1 wallet", "12 positions", "3 strategies". */
export function useCustomerCounts() {
  const t = useTranslations();
  const locale = useLocale();
  return useMemo(() => {
    const number = new Intl.NumberFormat(locale);
    return {
      wallets: (count: number) =>
        t(
          count === 1
            ? "DashboardMarkets.customers.oneWallet"
            : "DashboardMarkets.customers.walletCount",
          { count: number.format(count) }
        ),
      positions: (count: number) =>
        t(
          count === 1
            ? "DashboardMarkets.customers.onePosition"
            : "DashboardMarkets.customers.positionCount",
          { count: number.format(count) }
        ),
      strategies: (count: number) =>
        t(
          count === 1
            ? "DashboardMarkets.customers.oneStrategy"
            : "DashboardMarkets.customers.strategyCount",
          { count: number.format(count) }
        ),
    };
  }, [locale, t]);
}

function subscribeToCompactViewport(onChange: () => void) {
  const query = window.matchMedia(COMPACT_VIEWPORT);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** The phone's narrower field, read after hydration so the server's markup still matches. */
function useCompactViewport(): boolean {
  return useSyncExternalStore(
    subscribeToCompactViewport,
    () => window.matchMedia(COMPACT_VIEWPORT).matches,
    () => false
  );
}

/**
 * Holds a list at the height it had before a search or filter narrowed it, so a short answer
 * never pulls the page up under the pointer. The hold stops at one viewport: that already keeps
 * the search where it sits on screen, and a single match never tops a page of blank rows.
 */
function useHeldHeight(narrowed: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    if (narrowed || !ref.current) return;
    const measured = ref.current.offsetHeight;
    setHeight((current) => (current === measured ? current : measured));
  });
  return {
    ref,
    style: narrowed && height ? { minHeight: `min(${height}px, 100dvh)` } : undefined,
  };
}

const WALLET_HEADERS = [
  ["wallet", "DashboardMarkets.customers.customerWallet"],
  ["strategies", "DashboardMarkets.customers.strategies"],
  ["positions", "DashboardMarkets.customers.positions"],
  ["value", "DashboardMarkets.customers.valueInStrategies"],
] as const;

interface WalletQuery {
  search: string;
  strategy: Pick<CustomerStrategyRow, "id" | "name" | "provider" | "providerReference"> | null;
}

interface WalletPaging {
  scope: string;
  cursor?: string;
  cursors: string[];
}

const SEARCH_DEBOUNCE_MS = 300;

function strategyNames(row: CustomerWalletRow): string {
  return row.strategies.join(", ");
}

/**
 * Below 56rem each wallet is a two-line row: the address and its value, then its facts. A value
 * wider than the row has room for wraps between its mints.
 */
function WalletRows({ rows }: { rows: readonly CustomerWalletRow[] }) {
  const { positions } = useCustomerCounts();
  return (
    <ul className="flex flex-col @4xl:hidden">
      {rows.map((row) => (
        <li className={CUSTOMER_WALLET_ROW} key={row.address}>
          <span className="flex items-center justify-between gap-3 text-body text-primary">
            <CustomerWalletAddress
              address={row.address}
              reference={row.reference}
              className="font-medium"
            />
            <CustomerHoldingValue className="min-w-0 text-right" holding={row.holding} />
          </span>
          <span className="text-xs text-secondary tabular-nums">
            <RecordFacts facts={[strategyNames(row), positions(row.positionCount)]} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** From 56rem the wallets are a table: the wallet, its strategies, positions and value. */
function WalletTable({ rows }: { rows: readonly CustomerWalletRow[] }) {
  const t = useTranslations();
  const locale = useLocale();
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <div className={cn(CUSTOMER_TABLE_FRAME, "hidden @4xl:block")}>
      <Table className={EARN_TABLE}>
        <caption className="sr-only">{t("DashboardMarkets.customers.byWallet")}</caption>
        <TableHeader>
          <TableRow>
            {WALLET_HEADERS.map(([column, label]) => (
              <TableHead
                className={cn(PAYMENTS_TABLE_HEAD, CUSTOMER_WALLET_COLUMNS[column])}
                key={column}
                scope="col"
              >
                {t(label)}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.address}>
              <TableCell className={cn(WALLET_CELL, "font-medium")}>
                <CustomerWalletAddress address={row.address} reference={row.reference} />
              </TableCell>
              <TableCell className={cn(WALLET_CELL, "truncate")} title={strategyNames(row)}>
                {strategyNames(row)}
              </TableCell>
              <TableCell align="right" className={WALLET_CELL} numeric>
                {count.format(row.positionCount)}
              </TableCell>
              <TableCell align="right" className={cn(WALLET_CELL, "whitespace-normal")}>
                <CustomerHoldingValue holding={row.holding} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** The portfolio owns the list state so a visit to a wallet keeps the reader's place. */
export function useCustomerWalletList(view: EarnCustomerView) {
  const [query, setQuery] = useState<WalletQuery>({ search: "", strategy: null });
  const [pageSize, setPageSize] = useState<number>(WALLET_PAGE_SIZES[0]);
  const typed = query.search.trim();
  const [settled, setSettled] = useState("");
  if (typed === "" && settled !== "") setSettled("");
  useEffect(() => {
    if (typed === "") return;
    const timer = setTimeout(() => setSettled(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const search = typed === "" ? "" : settled;
  const scope = JSON.stringify([view, query.strategy?.id, search, pageSize]);
  const [stored, setPaging] = useState<WalletPaging>({ scope, cursors: [] });
  if (stored.scope !== scope) setPaging({ scope, cursors: [] });
  const paging = stored.scope === scope ? stored : { scope, cursors: [] };
  return {
    view,
    query,
    search,
    pageSize,
    paging,
    setPaging,
    updateQuery: (change: Partial<WalletQuery>) =>
      setQuery((current) => ({ ...current, ...change })),
    resize: setPageSize,
    showAll: (strategy: WalletQuery["strategy"]) => {
      setQuery({ search: "", strategy });
      setPageSize(WALLET_PAGE_SIZES[0]);
      setPaging((current) => ({ scope: current.scope, cursors: [] }));
    },
  };
}

type WalletListRead =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "empty" }
  | { status: "read"; rows: readonly CustomerWalletRow[] };

function walletListRead({
  customers,
  isCurrent,
  isSameList,
  error,
}: ReturnType<typeof useEarnCustomers>): WalletListRead {
  if (customers === undefined)
    return error === undefined ? { status: "loading" } : { status: "failed" };
  if (!isCurrent && error !== undefined) return { status: "failed" };
  if (!isSameList) return { status: "loading" };
  if (customers.customers.length === 0) return { status: isCurrent ? "empty" : "loading" };
  return {
    status: "read",
    rows: customers.customers.map(customerWalletRow),
  };
}

export function useCustomerWalletRead(list: ReturnType<typeof useCustomerWalletList>) {
  const { paging, setPaging } = list;
  const { strategy } = list.query;
  return useEarnCustomers(
    {
      view: list.view,
      provider: strategy?.provider,
      providerReference: strategy?.providerReference,
      search: list.search === "" ? undefined : list.search,
      cursor: paging.cursor,
      limit: list.pageSize,
    },
    ({ customers }) => {
      if (customers.length > 0 || paging.cursors.length === 0) return;
      const cursors = paging.cursors.slice(0, -1);
      setPaging((current) =>
        current.scope === paging.scope && current.cursor === paging.cursor
          ? { scope: paging.scope, cursor: cursors.at(-1), cursors }
          : current
      );
    }
  );
}

export function CustomersByWallet({
  list,
  strategies,
  customers,
}: {
  list: ReturnType<typeof useCustomerWalletList>;
  strategies: readonly CustomerStrategyRow[];
  customers: ReturnType<typeof useCustomerWalletRead>;
}) {
  const t = useTranslations();
  const compact = useCompactViewport();
  const { query, pageSize, paging, setPaging, updateQuery, resize } = list;
  const narrowedBy = narrowing(query);
  const options = useMemo(
    () => strategies.map((row) => ({ value: row.id, label: row.name })),
    [strategies]
  );
  const read = walletListRead(customers);
  const held = useHeldHeight(narrowedBy !== null);
  const nextCursor = customers.isCurrent ? (customers.customers?.nextCursor ?? null) : null;
  const { page, pageCount, goToPage } = useCursorPagination(paging, nextCursor, setPaging);
  const total = customers.customers?.total ?? 0;
  const turning = customers.isSameList && !customers.isCurrent && customers.error === undefined;
  const shownPageCount =
    turning || nextCursor !== null ? Math.max(pageCount, Math.ceil(total / pageSize)) : pageCount;

  return (
    <>
      <ListToolbar
        className={CUSTOMER_WALLET_TOOLBAR}
        filters={
          <FilterMenu
            label={t("DashboardMarkets.customers.filter")}
            searchPlaceholder={t("DashboardMarkets.customers.searchFilters")}
            sections={[
              {
                id: "strategy",
                label: t("DashboardMarkets.customers.strategy"),
                value: query.strategy?.name,
                content: (
                  <FilterMenuOptions
                    anyLabel={t("DashboardMarkets.customers.allStrategies")}
                    onChange={(id) =>
                      updateQuery({ strategy: strategies.find((row) => row.id === id) ?? null })
                    }
                    options={options}
                    value={query.strategy?.id}
                  />
                ),
              },
            ]}
          />
        }
      >
        {total > WALLET_PAGE_SIZES[0] ? (
          <RowsPerPageSelect onChange={resize} sizes={WALLET_PAGE_SIZES} value={pageSize} />
        ) : null}
        <SearchInput
          aria-label={t("DashboardMarkets.customers.searchWalletLabel")}
          className={CUSTOMER_WALLET_SEARCH}
          clear={{
            label: t("DashboardMarkets.customers.clearSearch"),
            onClear: () => updateQuery({ search: "" }),
          }}
          onChange={(event) => updateQuery({ search: event.currentTarget.value })}
          placeholder={t(
            compact
              ? "DashboardMarkets.customers.searchShort"
              : "DashboardMarkets.customers.searchWallet"
          )}
          value={query.search}
        />
      </ListToolbar>
      <div
        aria-busy={read.status === "loading"}
        className="flex min-w-0 flex-col gap-4"
        ref={held.ref}
        style={held.style}
      >
        <WalletListBody
          narrowedBy={narrowedBy}
          onClear={() =>
            updateQuery(narrowedBy === "strategy" ? { strategy: null } : { search: "" })
          }
          onRetry={customers.retry}
          read={read}
        />
        {shownPageCount > 1 ? (
          <ArrowPagination
            disabled={turning}
            onPageChange={goToPage}
            page={page}
            pageCount={shownPageCount}
          />
        ) : null}
      </div>
    </>
  );
}

function narrowing({ search, strategy }: WalletQuery): "search" | "strategy" | null {
  if (search.trim() !== "") return "search";
  return strategy === null ? null : "strategy";
}

function WalletListBody({
  read,
  narrowedBy,
  onClear,
  onRetry,
}: {
  read: WalletListRead;
  narrowedBy: ReturnType<typeof narrowing>;
  onClear: () => void;
  onRetry: () => void;
}) {
  const t = useTranslations();
  switch (read.status) {
    case "loading":
      return <CustomerWalletsSkeleton />;
    case "failed":
      return (
        <RecordLoadError
          description={t("DashboardMarkets.customers.readFailedLine")}
          onRetry={onRetry}
          title={t("DashboardMarkets.customers.readFailed")}
        />
      );
    case "empty":
      return narrowedBy ? (
        <ListEmptyState
          action={
            <Button onClick={onClear} size="sm" type="button" variant="secondary">
              {t(
                narrowedBy === "strategy"
                  ? "DashboardMarkets.customers.clearStrategy"
                  : "DashboardMarkets.customers.clearFilters"
              )}
            </Button>
          }
          description={t(
            narrowedBy === "strategy"
              ? "DashboardMarkets.customers.noStrategyMatchHint"
              : "DashboardMarkets.customers.noWalletMatchHint"
          )}
          message={t("DashboardMarkets.customers.noWalletMatch")}
        />
      ) : (
        <ListEmptyState message={t("DashboardMarkets.customers.emptyView")} />
      );
    case "read":
      return (
        <>
          <WalletRows rows={read.rows} />
          <WalletTable rows={read.rows} />
        </>
      );
    default: {
      const exhaustive: never = read;
      throw new Error(`Unhandled wallet list read: ${JSON.stringify(exhaustive)}`);
    }
  }
}
