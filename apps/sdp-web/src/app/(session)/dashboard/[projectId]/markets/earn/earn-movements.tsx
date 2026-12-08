"use client";

import type { EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions, type FilterMenuSection } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { type ReactNode, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  EarnMovementsSkeleton,
  EarnTableSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import {
  isEarnOperationTerminal,
  mergeOperations,
  useEarnLinkedOperation,
  useEarnOperations,
} from "@/lib/earn-operations";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import { usePagedList } from "@/lib/use-paged-list";
import {
  formatIntentAmount,
  formatOperationAmount,
  formatTokenValue,
  shortenMarketAddress,
} from "./earn-format";
import { type EarnFundingWallet, walletDisplayName } from "./earn-funding-wallets";
import {
  EARN_MOVEMENTS_PAGE_SIZE,
  type EarnMovementQuery,
  earnMovementReads,
  isEarnMovementQueryActive,
  matchesEarnMovementQuery,
} from "./earn-movement-list";
import {
  EARN_MOVEMENT_WORDS,
  type EarnMovement,
  earnMovementHolding,
  earnMovementStatus,
  earnMovementStrategy,
  isEarnMovement,
  movementAmountSign,
  movementTokenAmount,
} from "./earn-movement-status";
import { EarnRowIdentity } from "./earn-page-blocks";
import { type EarnStrategyAsset, earnMintAsset, earnStrategyAsset } from "./earn-strategy";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { EARN_TABLE, EARN_TABLE_FRAME } from "./earn-table-layout";
import {
  HOLDINGS_MOVEMENT_COLUMNS,
  HOLDINGS_MOVEMENTS_BODY,
  HOLDINGS_MOVEMENTS_SEARCH,
  HOLDINGS_MOVEMENTS_TOOLBAR,
} from "./holdings/holdings-layout";
import { StrategyDetailsModal } from "./strategy-details-modal";
import { hasStrategyDetails, type StrategyForDetails } from "./strategy-details-sections";
import { useEarnActiveMovementIds, useEarnMovementHistory } from "./use-earn-movement-reads";
import { useStrategyDisclosure } from "./use-strategy-disclosure";

/** What a recovery or a provider cancellation gave back, as its reason reads. */
const SETTLED_MESSAGE = {
  cancelled: "DashboardEarn.core.returned",
  recovered: "DashboardEarn.core.recovered",
} as const satisfies Record<
  Exclude<NonNullable<NonNullable<Operation["result"]>["settlementOutcome"]>, "delivered">,
  MessageKey
>;

/** Direction, as the Filter offers it and the Movement column names it. */
const DIRECTION_LABELS = {
  "earn.deposit": "DashboardEarn.activity.deposit",
  "earn.withdraw": "DashboardEarn.activity.withdrawal",
} as const satisfies Record<Operation["kind"], MessageKey>;

const DIRECTIONS = Object.keys(DIRECTION_LABELS) as (keyof typeof DIRECTION_LABELS)[];

/** Whether a row is the movement a "View in Earn" link names: its operation or its ledger row. */
function isLinkedMovement(operation: Operation, movementId: string | null): boolean {
  return (
    movementId !== null &&
    (operation.id === movementId ||
      (operation.resourceRef?.kind === "earn.movement" && operation.resourceRef.id === movementId))
  );
}

/** One Activity row, worked out once per read: what it shows and what search reads in it. */
interface EarnActivityRow {
  operation: EarnMovement;
  asset: EarnStrategyAsset | undefined;
  direction: string;
  /** What it moved money in (`earnMovementHolding`), undefined when no read has it. */
  name: string | undefined;
  /** The strategy the row opens once it has ended, when it reports details. */
  details: StrategyForDetails | undefined;
  amount: string;
  status: { label: string; tone: StatusTone };
  reason: string | undefined;
  wallet: string;
  searchText: string;
}

/**
 * The wallet a movement moves: a deposit's source, or the source SDP recorded for a withdrawal,
 * else its position's custody wallet. A custody wallet reads by its label, else its address; an
 * owner wallet by its address. Only Solana addresses render, never an SDP id.
 */
function movementWallet(
  operation: Operation,
  position: Pick<EarnVaultPosition, "custodyWalletId"> | undefined,
  walletById: ReadonlyMap<string, EarnFundingWallet>
): string {
  const source =
    operation.intent.kind === "earn.deposit"
      ? operation.intent.source
      : (operation.result?.source ??
        (position === undefined ? undefined : { walletId: position.custodyWalletId }));
  if (source === undefined) return "—";
  if ("ownerAddress" in source) return shortenMarketAddress(source.ownerAddress);
  const wallet = walletById.get(source.walletId);
  return wallet === undefined
    ? "—"
    : walletDisplayName(wallet, shortenMarketAddress(wallet.publicKey));
}

/**
 * Why a movement stands where it does: where work in flight is, why it failed, or what a recovery
 * or cancellation gave back. A delivery needs none: Amount shows what arrived.
 */
function movementReason(
  operation: EarnMovement,
  shareMint: string | undefined,
  locale: string,
  t: ReturnType<typeof useTranslations>
): string | undefined {
  if (!isEarnOperationTerminal(operation)) {
    return t(`DashboardEarn.core.status.${operation.status}` as const);
  }
  if (operation.error) return operation.error.message;
  const settled = operation.result?.settledAmount;
  const outcome = operation.result?.settlementOutcome;
  if (!settled || !outcome || outcome === "delivered") return undefined;
  return `${t(SETTLED_MESSAGE[outcome])}: ${formatOperationAmount(settled, shareMint, locale, t)}`;
}

interface EarnActivityReads<Strategy extends StrategyForDetails> {
  strategies: readonly Strategy[] | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  walletById: ReadonlyMap<string, EarnFundingWallet>;
  locale: string;
  t: ReturnType<typeof useTranslations>;
}

function earnActivityRow<Strategy extends StrategyForDetails>(
  operation: EarnMovement,
  { strategies, positions, walletById, locale, t }: EarnActivityReads<Strategy>
): EarnActivityRow {
  const holding = earnMovementHolding(operation, strategies, positions);
  const strategy = earnMovementStrategy(operation, strategies, positions);
  const shareMint = holding.position?.shareMint ?? strategy?.shareMint;
  const word = earnMovementStatus(operation);
  const status = {
    label: t(`DashboardEarn.movementStatus.${word.word}` as const),
    tone: word.tone,
  };
  // Signed by where the money went; a withdrawal with no token amount yet reads as asked.
  const token = movementTokenAmount(operation);
  const amount = token
    ? `${movementAmountSign(operation)}${formatTokenValue(token.value, token.mint, locale)}`
    : formatIntentAmount(operation.intent, locale, t);
  const mint = token?.mint ?? holding.position?.tokenMint;
  const direction = t(DIRECTION_LABELS[operation.kind]);
  const wallet = movementWallet(operation, holding.position, walletById);
  return {
    operation,
    asset: mint === undefined ? strategy && earnStrategyAsset(strategy) : earnMintAsset(mint),
    direction,
    name: holding.name,
    details: strategy !== undefined && hasStrategyDetails(strategy) ? strategy : undefined,
    amount,
    status,
    reason: movementReason(operation, shareMint, locale, t),
    wallet,
    searchText: [direction, status.label, holding.name, strategy?.name, wallet].join(" "),
  };
}

/** Filter (Direction, Status, Strategy) and the search. */
function EarnActivityToolbar({
  onQueryChange,
  query,
  strategyOptions,
}: {
  onQueryChange: (change: Partial<EarnMovementQuery>) => void;
  query: EarnMovementQuery;
  strategyOptions: readonly { value: string; label: string }[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const anyLabel = t("Shared.SharedComponents.any");
  const words = useMemo(() => {
    const collator = new Intl.Collator(locale, { sensitivity: "base" });
    return EARN_MOVEMENT_WORDS.map((value) => ({
      value,
      label: t(`DashboardEarn.movementStatus.${value}` as const),
    })).sort((left, right) => collator.compare(left.label, right.label));
  }, [locale, t]);
  const sections: FilterMenuSection[] = [
    {
      id: "direction",
      label: t("DashboardEarn.activity.direction"),
      value: query.kind && t(DIRECTION_LABELS[query.kind]),
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(value) => onQueryChange({ kind: DIRECTIONS.find((kind) => kind === value) })}
          options={DIRECTIONS.map((value) => ({ value, label: t(DIRECTION_LABELS[value]) }))}
          value={query.kind}
        />
      ),
    },
    {
      id: "status",
      label: t("DashboardEarn.activity.status"),
      value: words.find(({ value }) => value === query.word)?.label,
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(value) =>
            onQueryChange({ word: EARN_MOVEMENT_WORDS.find((word) => word === value) })
          }
          options={words}
          value={query.word}
        />
      ),
    },
    {
      id: "strategy",
      label: t("DashboardEarn.activity.strategy"),
      value: strategyOptions.find(({ value }) => value === query.strategyId)?.label,
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(strategyId) => onQueryChange({ strategyId })}
          options={strategyOptions}
          value={query.strategyId}
        />
      ),
    },
  ];
  return (
    <ListToolbar
      className={HOLDINGS_MOVEMENTS_TOOLBAR}
      filters={
        <FilterMenu
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={sections}
        />
      }
    >
      <SearchInput
        aria-label={t("DashboardEarn.activity.searchLabel")}
        className={HOLDINGS_MOVEMENTS_SEARCH}
        clear={{
          label: t("DashboardEarn.activity.clearSearch"),
          onClear: () => onQueryChange({ search: "" }),
        }}
        onChange={(event) => onQueryChange({ search: event.target.value })}
        placeholder={t("DashboardEarn.activity.search")}
        value={query.search}
      />
    </ListToolbar>
  );
}

/**
 * One movement: what moved and in what, its amount, where it stands and why, its wallet and when
 * it started. A row still moving opens its review; one that has ended opens its strategy's
 * details, and stays a plain row when there are none to show.
 */
function EarnActivityRowView({
  linked,
  onReview,
  row,
}: {
  /** The movement a "View in Earn" link opened this tab on. */
  linked: boolean;
  onReview: (operation: Operation) => void;
  row: EarnActivityRow;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const details = useStrategyDisclosure();
  const anchorRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!linked) return;
    anchorRef.current?.scrollIntoView({ block: "center" });
    // Shown: the link is spent, so switching back to Activity later does not mark the row again.
    replaceDashboardSearchParams({ [EARN_MOVEMENT_PARAM]: null });
  }, [linked]);
  const { operation } = row;
  const pending = !isEarnOperationTerminal(operation);
  const detailed = pending ? undefined : row.details;
  const identity = (
    <EarnRowIdentity asset={row.asset} detail={row.name ?? "—"} name={row.direction} />
  );
  let opener: ReactNode = identity;
  if (pending) {
    opener = (
      <button
        aria-haspopup="dialog"
        aria-label={t("DashboardEarn.activity.review", {
          movement: [row.direction, row.name].filter(Boolean).join(", "),
        })}
        className={cn(DASHBOARD_TABLE_ROW_LINK.link, "block w-full min-w-0 text-left")}
        data-earn-activity-row={operation.id}
        onClick={() => onReview(operation)}
        type="button"
      >
        {identity}
      </button>
    );
  } else if (detailed) {
    opener = (
      <button
        aria-haspopup="dialog"
        aria-label={t("DashboardMarkets.strategyDetails.show", { name: detailed.name })}
        className={cn(DASHBOARD_TABLE_ROW_LINK.link, "block w-full min-w-0 text-left")}
        data-earn-activity-row={operation.id}
        data-earn-details-id={details.detailsId}
        onClick={details.open}
        type="button"
      >
        {identity}
      </button>
    );
  }
  const time = formatDateTime(locale, timeZone, operation.createdAt);
  return (
    <>
      <TableRow
        aria-current={linked ? "true" : undefined}
        className={cn(
          (pending || detailed) && DASHBOARD_TABLE_ROW_LINK.row,
          // The linked row takes the rail's wash.
          linked && "bg-primary/4"
        )}
        data-earn-movement-id={operation.id}
      >
        <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_MOVEMENT_COLUMNS.movement)}>
          <span className="block min-w-0" ref={anchorRef}>
            {opener}
          </span>
        </TableCell>
        <TableCell
          className={cn(
            PAYMENTS_TABLE_CELL,
            HOLDINGS_MOVEMENT_COLUMNS.amount,
            "text-primary tabular-nums"
          )}
        >
          <span className="block whitespace-nowrap">{row.amount}</span>
          {/* On a phone the status column drops out, so the word reads here. */}
          <StatusText className="block truncate @2xl:hidden" tone={row.status.tone}>
            {row.status.label}
          </StatusText>
        </TableCell>
        <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_MOVEMENT_COLUMNS.status)}>
          <StatusText className="block truncate" tone={row.status.tone}>
            {row.status.label}
          </StatusText>
          {row.reason ? (
            <span className="line-clamp-2 text-pretty text-tertiary" title={row.reason}>
              {row.reason}
            </span>
          ) : null}
        </TableCell>
        <TableCell
          className={cn(
            PAYMENTS_TABLE_CELL,
            HOLDINGS_MOVEMENT_COLUMNS.wallet,
            "truncate text-secondary"
          )}
        >
          {row.wallet}
        </TableCell>
        <TableCell
          className={cn(
            PAYMENTS_TABLE_CELL,
            HOLDINGS_MOVEMENT_COLUMNS.created,
            "text-secondary tabular-nums"
          )}
        >
          <time dateTime={operation.createdAt}>{time}</time>
        </TableCell>
      </TableRow>
      {details.isOpen && detailed ? (
        <StrategyDetailsModal
          detailsId={details.detailsId}
          name={detailed.name}
          onClose={details.close}
        >
          <EarnStrategyDetails strategy={detailed} />
        </StrategyDetailsModal>
      ) : null}
    </>
  );
}

/** Older history to read: the feed's, or the filtered read's. */
interface EarnActivityOlder {
  hasMore: boolean;
  loading: boolean;
  /** The newest page is being read again, so the next one waits for it. */
  waiting: boolean;
  failed: boolean;
  load: () => void;
}

function EarnActivityTable({
  linkedIds,
  onReview,
  rows,
}: {
  linkedIds: ReadonlySet<string>;
  onReview: (operation: Operation) => void;
  rows: readonly EarnActivityRow[];
}) {
  const t = useTranslations();
  return (
    <div className={EARN_TABLE_FRAME}>
      <Table className={EARN_TABLE} data-holdings-table="movements">
        <TableHeader>
          <TableRow>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.movement)}>
              {t("DashboardEarn.activity.movement")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.amount)}>
              {t("DashboardEarn.activity.amount")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.status)}>
              {t("DashboardEarn.activity.status")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.wallet)}>
              {t("DashboardEarn.activity.wallet")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.created)}>
              {t("DashboardEarn.activity.created")}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <EarnActivityRowView
              key={row.operation.id}
              linked={linkedIds.has(row.operation.id)}
              onReview={onReview}
              row={row}
            />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function LoadOlder({ older }: { older: EarnActivityOlder }) {
  const t = useTranslations();
  return (
    <Button
      className="self-start"
      disabled={older.waiting}
      loading={older.loading}
      onClick={older.load}
      size="sm"
      type="button"
      variant="secondary"
    >
      {t("Shared.SharedComponents.loadMore")}
    </Button>
  );
}

/**
 * Where Load more reads from: a filter's own history, or the feed's for no filter or search alone
 * (which covers the rows the feed has read). An in-flight word reads the feed's active set, which
 * is whole, so it has nothing older.
 */
function earnActivityOlder(
  reads: ReturnType<typeof earnMovementReads>,
  query: EarnMovementQuery,
  history: ReturnType<typeof useEarnMovementHistory>,
  feed: ReturnType<typeof useEarnOperations>
): EarnActivityOlder | undefined {
  if (reads.history !== null) {
    return {
      hasMore: history.hasMore,
      loading: history.isLoadingMore,
      waiting: false,
      failed: history.olderFailed,
      load: () => void history.loadMore(),
    };
  }
  if (reads.never || query.word !== undefined) return undefined;
  return {
    hasMore: feed.hasMore,
    loading: feed.isLoadingMore,
    waiting: feed.isRefreshingHistory,
    failed: false,
    load: () => void feed.loadMore(),
  };
}

/** Nothing yet, nothing matching or a failed read sits in the middle of the footprint. */
const EARN_ACTIVITY_CENTERED = "flex flex-1 flex-col justify-center";

/** Why a query lists nothing, and the one way on from there. */
function EarnActivityEmpty({
  filterFailed,
  older,
  onClear,
  queryActive,
}: {
  filterFailed: boolean;
  older: EarnActivityOlder | undefined;
  onClear: () => void;
  queryActive: boolean;
}) {
  const t = useTranslations();
  if (filterFailed) {
    return (
      <ListEmptyState
        description={t("DashboardEarn.activity.errorDescription")}
        message={t("DashboardEarn.activity.errorTitle")}
      />
    );
  }
  if (older?.hasMore) {
    // Never "nothing matches" while older history remains unread.
    return (
      <ListEmptyState
        action={<LoadOlder older={older} />}
        description={t(
          older.failed
            ? "DashboardEarn.activity.olderFailed"
            : "DashboardEarn.activity.noMatchSoFar"
        )}
        message={t("DashboardEarn.activity.noMatchTitle")}
      />
    );
  }
  if (queryActive) {
    return (
      <ListEmptyState
        action={
          <Button onClick={onClear} size="sm" type="button" variant="secondary">
            {t("DashboardEarn.activity.clearAll")}
          </Button>
        }
        description={t("DashboardEarn.activity.noMatchDescription")}
        message={t("DashboardEarn.activity.noMatchTitle")}
      />
    );
  }
  return (
    <ListEmptyState
      description={t("DashboardEarn.core.noOperationsDescription")}
      message={t("DashboardEarn.core.noOperationsTitle")}
    />
  );
}

/**
 * This page of rows, or what stands in for the list at its footprint: a failed first read, a
 * filter still reading, or why nothing is listed.
 */
function EarnActivityBody({
  failed,
  filterFailed,
  filterLoading,
  linkedIds,
  older,
  onClear,
  onReview,
  paging: { page, pageCount, setPage },
  queryActive,
  rows,
  total,
}: {
  /** The feed's first read failed, so there is nothing to list. */
  failed: boolean;
  filterFailed: boolean;
  filterLoading: boolean;
  linkedIds: ReadonlySet<string>;
  older: EarnActivityOlder | undefined;
  onClear: () => void;
  onReview: (operation: Operation) => void;
  paging: { page: number; pageCount: number; setPage: (page: number) => void };
  queryActive: boolean;
  /** This page's rows. */
  rows: readonly EarnActivityRow[];
  /** How many rows the query lists across every page. */
  total: number;
}) {
  const t = useTranslations();
  if (failed) {
    return (
      <div className={EARN_ACTIVITY_CENTERED}>
        <ListEmptyState
          description={t("DashboardEarn.activity.errorDescription")}
          message={t("DashboardEarn.activity.errorTitle")}
        />
      </div>
    );
  }
  if (filterLoading) return <EarnTableSkeleton columns={HOLDINGS_MOVEMENT_COLUMNS} rows={4} />;
  if (total === 0) {
    return (
      <div className={EARN_ACTIVITY_CENTERED}>
        <EarnActivityEmpty
          filterFailed={filterFailed}
          older={older}
          onClear={onClear}
          queryActive={queryActive}
        />
      </div>
    );
  }
  return (
    <>
      {filterFailed ? (
        <Callout variant="warning">{t("DashboardEarn.activity.readFailed")}</Callout>
      ) : null}
      <EarnActivityTable linkedIds={linkedIds} onReview={onReview} rows={rows} />
      {pageCount > 1 ? (
        <ArrowPagination onPageChange={setPage} page={page} pageCount={pageCount} />
      ) : null}
      {older?.failed ? (
        <Callout variant="warning">{t("DashboardEarn.activity.olderFailed")}</Callout>
      ) : null}
      {older?.hasMore && page === pageCount ? <LoadOlder older={older} /> : null}
    </>
  );
}

export interface EarnMovementsProps {
  /** Opens a movement still under way in the review dialog. */
  onReview: (operation: Operation) => void;
  positions?: readonly EarnVaultPosition[];
  /** The project's own shelf: the strategies the Filter offers. */
  shelf?: readonly Pick<StrategyForDetails, "id" | "name">[];
  /** Every strategy the workspace read, to name a row and open its details. */
  strategies?: readonly StrategyForDetails[];
  /** The custody wallets, to name a row's wallet. */
  wallets?: readonly EarnFundingWallet[];
}

/**
 * Earn's Activity: every movement, newest first, 25 a page, narrowed by Filter (Direction, Status,
 * Strategy) and search. The shared feed holds all active work and the newest history, and polls
 * it; a filter reads its history from the API a page at a time and the strategy's active ids
 * once per change in the feed, never on a timer, so the list stays one batched poll. A row's
 * word comes from the feed's projection, never from the stored status a read matched.
 *
 * A "View in Earn" link (`?transaction=`) clears the filter, turns to its row's page, marks it and
 * scrolls it into view; one the feed has not loaded is read once by movement and placed by date.
 * A link to work still under way opens its review too, once, which is the only way to a
 * preparation, since Activity lists none.
 */
export function EarnMovements({
  onReview,
  positions,
  shelf,
  strategies,
  wallets,
}: EarnMovementsProps) {
  const t = useTranslations();
  const locale = useLocale();
  const feed = useEarnOperations();
  const [query, setQuery] = useState<EarnMovementQuery>({ search: "" });
  const linkedParam = useDashboardSearchParam(EARN_MOVEMENT_PARAM);
  // The mark outlives the param, which its row drops once shown, and follows a newer link,
  // which lands on an unfiltered list.
  const [linkedMovementId, setLinkedMovementId] = useState(linkedParam);
  if (linkedParam !== null && linkedParam !== linkedMovementId) {
    setLinkedMovementId(linkedParam);
    setQuery({ search: "" });
  }
  const feedLinked = feed.operations?.find((operation) =>
    isLinkedMovement(operation, linkedMovementId)
  );
  // The feed holds the newest history, so once it has loaded without the link one read asks for
  // the operation behind the movement. The row joins this list only, in date order.
  const linkedOperation = useEarnLinkedOperation(
    feed.operations !== undefined && feedLinked === undefined ? linkedMovementId : null
  );
  const linkedTarget = feedLinked ?? linkedOperation ?? undefined;

  const reads = earnMovementReads(query);
  const history = useEarnMovementHistory(reads.history);
  const active = useEarnActiveMovementIds(reads.active, feed.activeIds);
  const historyStrategyId = reads.history?.strategyId;
  const strategyIds = useMemo(() => {
    const ids = new Set(active.ids);
    if (historyStrategyId !== undefined) for (const { id } of history.operations ?? []) ids.add(id);
    return ids;
  }, [active.ids, history.operations, historyStrategyId]);

  const walletById = useMemo(
    () => new Map(wallets?.map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const described = useMemo(() => {
    // A filtered read's rows still under way only say which strategy they belong to: the feed
    // holds every active row as SDP projects it now.
    const loaded = mergeOperations(
      feed.operations ?? [],
      history.operations?.filter(isEarnOperationTerminal) ?? [],
      linkedOperation ? [linkedOperation] : []
    );
    return loaded
      .filter(isEarnMovement)
      .map((operation) =>
        earnActivityRow(operation, { strategies, positions, walletById, locale, t })
      );
  }, [
    feed.operations,
    history.operations,
    linkedOperation,
    locale,
    positions,
    strategies,
    t,
    walletById,
  ]);
  const listed = reads.never
    ? []
    : described.filter((row) =>
        matchesEarnMovementQuery(row.operation, query, {
          strategyIds,
          searchText: () => row.searchText,
        })
      );
  const { page, pageCount, visible, setPage, reset } = usePagedList(
    listed,
    EARN_MOVEMENTS_PAGE_SIZE
  );
  const linkedIds = new Set(
    listed
      .filter(
        ({ operation }) =>
          isLinkedMovement(operation, linkedMovementId) || operation.id === linkedOperation?.id
      )
      .map(({ operation }) => operation.id)
  );
  // A link lands on its row's page once; paging away later is the reader's.
  const [turnedFor, setTurnedFor] = useState<string | null>(null);
  const linkedIndex = listed.findIndex(({ operation }) => linkedIds.has(operation.id));
  if (linkedMovementId !== null && linkedIndex >= 0 && turnedFor !== linkedMovementId) {
    setTurnedFor(linkedMovementId);
    setPage(Math.floor(linkedIndex / EARN_MOVEMENTS_PAGE_SIZE) + 1);
  }
  // Once per link: work still under way opens its review, and a preparation, which has no row
  // to show, spends the link here.
  const openedFor = useRef<string | null>(null);
  const openLinkedReview = useEffectEvent((operation: Operation) => {
    if (!isEarnOperationTerminal(operation)) onReview(operation);
    if (!isEarnMovement(operation)) replaceDashboardSearchParams({ [EARN_MOVEMENT_PARAM]: null });
  });
  useEffect(() => {
    if (linkedTarget === undefined || linkedMovementId === null) return;
    if (openedFor.current === linkedMovementId) return;
    openedFor.current = linkedMovementId;
    openLinkedReview(linkedTarget);
  }, [linkedMovementId, linkedTarget]);

  const strategyOptions = useMemo(() => {
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    const byId = new Map(shelf?.map(({ id, name }) => [id, { value: id, label: name }] as const));
    return [...byId.values()].sort((left, right) => collator.compare(left.label, right.label));
  }, [locale, shelf]);

  if (feed.operations === undefined && !feed.error) return <EarnMovementsSkeleton />;

  const changeQuery = (change: Partial<EarnMovementQuery>) => {
    setQuery((current) => ({ ...current, ...change }));
    reset();
  };
  const clearQuery = () => {
    setQuery({ search: "" });
    reset();
  };
  const older = earnActivityOlder(reads, query, history, feed);
  const filterLoading =
    history.isLoading ||
    (reads.active !== null &&
      feed.activeIds !== undefined &&
      active.ids === undefined &&
      active.error === undefined);
  const queryActive = isEarnMovementQueryActive(query);
  // Nothing has moved yet, so there is nothing to narrow. A failed filtered read needs a query.
  const nothingYet = listed.length === 0 && !queryActive && older?.hasMore !== true;

  return (
    <div className={HOLDINGS_MOVEMENTS_BODY} data-earn-activity>
      {feed.operations !== undefined && !nothingYet ? (
        <EarnActivityToolbar
          onQueryChange={changeQuery}
          query={query}
          strategyOptions={strategyOptions}
        />
      ) : null}
      {feed.error && feed.operations !== undefined ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
      <EarnActivityBody
        failed={feed.operations === undefined}
        filterFailed={history.error !== undefined || active.error !== undefined}
        filterLoading={filterLoading}
        linkedIds={linkedIds}
        older={older}
        onClear={clearQuery}
        onReview={onReview}
        paging={{ page, pageCount, setPage }}
        queryActive={queryActive}
        rows={visible}
        total={listed.length}
      />
    </div>
  );
}
