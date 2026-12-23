"use client";

import { Popover } from "@base-ui/react/popover";
import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { OPERATION_KINDS, type Operation } from "@sdp/types/operations";
import { assertNever } from "@sdp/types/payments";
import type { ActivityScope, ActivityWallet } from "@sdp/types/unified-transactions";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import {
  FilterMenu,
  FilterMenuOptions,
  FilterMenuSearchOptions,
  type FilterMenuSection,
} from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { isAddress } from "@solana/kit";
import Link from "next/link";
import { useEffect, useMemo, useRef } from "react";
import { z } from "zod";
import {
  ActivityScopePicker,
  scopedHref,
  useActivityScope,
} from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import {
  EarnMovementsSkeleton,
  EarnTableSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DashboardIdentity, type IdentityTarget } from "@/components/dashboard-identity";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardUrlState } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import { isEarnOperationTerminal, mergeOperations, useEarnOperations } from "@/lib/earn-operations";
import { type EarnTabId, earnStrategyHref, earnTabHref } from "@/lib/earn-routes";
import { ACTIVITY_HREF, transactionHref } from "@/lib/payments-routes";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { usePagedList } from "@/lib/use-paged-list";
import {
  type EarnActivityOwners,
  earnActivityWallet,
  earnActivityWalletOptions,
  earnActivityWalletValue,
  pastedActivityWallet,
} from "./earn-activity-wallets";
import { type EarnFundingWallet, earnMovementWallet, movementSource } from "./earn-funding-wallets";
import { type EarnMovementAmount, earnMovementAmount } from "./earn-movement-amount";
import {
  activityPageParam,
  EARN_MOVEMENTS_PAGE_SIZE,
  type EarnActivityUrl,
  type EarnMovementQuery,
  earnActivityParams,
  earnMovementReads,
  isEarnMovementQueryActive,
  matchesEarnMovementQuery,
  readEarnActivityParams,
} from "./earn-movement-list";
import {
  deliveredAmount,
  EARN_MOVEMENT_WORDS,
  type EarnMovement,
  earnMovementHolding,
  earnMovementStatus,
  earnMovementStrategy,
  earnMovementWordKey,
  isEarnMovement,
  movementSettlement,
  movementTokenAmount,
  returnedShares,
} from "./earn-movement-status";
import { EarnRowIdentity } from "./earn-page-blocks";
import { earnInFlightReasonKey } from "./earn-pending-exit";
import { type EarnStrategyAsset, earnMintAsset, earnStrategyAsset } from "./earn-strategy";
import { EARN_ROW_CONTROL } from "./earn-strategy-record-row";
import { EARN_TABLE, EARN_TABLE_FRAME } from "./earn-table-layout";
import { earnCancelledNote } from "./earn-withdrawal-route-copy";
import { HOLDINGS_MOVEMENT_COLUMNS, HOLDINGS_MOVEMENTS_BODY } from "./holdings/holdings-layout";
import {
  canReviewInTreasury,
  type EarnActivityLink,
  isLinkedMovement,
} from "./use-earn-activity-link";
import { useEarnActivityOwners } from "./use-earn-activity-owners";
import { useEarnActiveMovementIds, useEarnMovementHistory } from "./use-earn-movement-reads";

/** Direction, as the Filter offers it and the Movement column names it. */
const DIRECTION_LABELS = {
  "earn.deposit": "DashboardEarn.activity.deposit",
  "earn.withdraw": "DashboardEarn.activity.withdrawal",
} as const satisfies Record<Operation["kind"], MessageKey>;

/** One Activity row, worked out once per read. */
interface EarnActivityRow {
  /** `activityWallet` names a customer's wallet, with its external ID once it has one. */
  operation: EarnMovement & { activityWallet?: ActivityWallet };
  asset: EarnStrategyAsset | undefined;
  direction: string;
  /** What it moved money in (`earnMovementHolding`), undefined when no read has it. */
  name: string | undefined;
  /** The strategy whose record the row opens once it has ended, when a shelf lists it. */
  record: { id: string; name: string } | undefined;
  amount: EarnMovementAmount;
  status: { label: string; tone: StatusTone };
  reason: string | undefined;
  wallet: string;
  /** The wallet's page or its customer, where a read names either. */
  walletTarget?: IdentityTarget;
  address?: string;
}

/**
 * Where work in flight is (its cancellation's, while one runs), why it failed, or what it settled
 * where the amount can't say.
 */
function movementReason(
  operation: EarnMovement,
  operations: readonly Operation[] | undefined,
  t: ReturnType<typeof useTranslations>
): string | undefined {
  if (operation.error) return operation.error.message;
  if (!isEarnOperationTerminal(operation)) {
    const reason = earnInFlightReasonKey(operation, operations);
    return reason && t(reason);
  }
  if (deliveredAmount(operation) || returnedShares(operation) !== undefined) return undefined;
  const settlement = movementSettlement(operation);
  if (settlement === "returned") return earnCancelledNote(operation, t);
  return settlement === "delivered" ? t("DashboardEarn.outcome.amountUnknown") : undefined;
}

interface EarnActivityReads<Strategy extends EarnStrategy> {
  /** The shared feed, which holds the operation cancelling a listed withdrawal. */
  operations: readonly Operation[] | undefined;
  strategies: readonly Strategy[] | undefined;
  positions: readonly EarnVaultPosition[] | undefined;
  walletById: ReadonlyMap<string, EarnFundingWallet>;
  locale: string;
  t: ReturnType<typeof useTranslations>;
}

function earnActivityRow<Strategy extends EarnStrategy>(
  operation: EarnActivityRow["operation"],
  { operations, strategies, positions, walletById, locale, t }: EarnActivityReads<Strategy>
): EarnActivityRow {
  const holding = earnMovementHolding(operation, strategies, positions);
  const strategy = earnMovementStrategy(operation, strategies, positions);
  const { word, tone } = earnMovementStatus(operation);
  const status = { label: t(earnMovementWordKey(word)), tone };
  const mint = movementTokenAmount(operation)?.mint ?? holding.position?.tokenMint;
  const asset = mint === undefined ? strategy && earnStrategyAsset(strategy) : earnMintAsset(mint);
  const direction = t(DIRECTION_LABELS[operation.kind]);
  const wallet = earnMovementWallet(operation, holding.position, walletById, "—");
  const source = movementSource(operation, holding.position);
  const owner =
    operation.activityWallet?.address ??
    (source && "ownerAddress" in source ? source.ownerAddress : undefined);
  const custody = source && "walletId" in source ? walletById.get(source.walletId) : undefined;
  const address = owner ?? custody?.publicKey;
  let walletTarget: IdentityTarget | undefined;
  if (owner) walletTarget = { kind: "customer", address: owner };
  else if (custody) walletTarget = { kind: "wallet", id: custody.id };
  return {
    operation,
    asset,
    direction,
    name: holding.name,
    record: strategy === undefined ? undefined : { id: strategy.id, name: strategy.name },
    amount: earnMovementAmount(operation, { markMint: asset?.mint, locale, t }),
    status,
    reason: movementReason(operation, operations, t),
    wallet,
    walletTarget,
    address,
  };
}

/** Filter (Direction, Status, Strategy, Wallet). */
function EarnActivityToolbar({
  onQueryChange,
  owners,
  query,
  strategyOptions,
  wallets,
  walletsFailed,
}: {
  onQueryChange: (change: EarnMovementQuery) => void;
  /** The customer wallets rows have named. */
  owners: EarnActivityOwners;
  query: EarnMovementQuery;
  strategyOptions: readonly { value: string; label: string }[];
} & Pick<EarnMovementsProps, "wallets" | "walletsFailed">) {
  const t = useTranslations();
  const locale = useLocale();
  const scope = useActivityScope();
  const href = useProjectHref();
  const anyLabel = t("Shared.SharedComponents.any");
  const words = useMemo(() => {
    const collator = new Intl.Collator(locale, { sensitivity: "base" });
    return EARN_MOVEMENT_WORDS.map((value) => ({
      value,
      label: t(earnMovementWordKey(value)),
    })).sort((left, right) => collator.compare(left.label, right.label));
  }, [locale, t]);
  const wallet = query.wallet && earnActivityWalletValue(query.wallet);
  const walletOptions = useMemo(
    () => earnActivityWalletOptions({ scope, wallets, owners, picked: wallet, locale }),
    [locale, owners, scope, wallet, wallets]
  );
  // A failed read leaves no custody wallet to wait for.
  const custodyWallets = wallets ?? (walletsFailed ? [] : undefined);
  const noWalletLabel = (text: string) => {
    if (scope !== "customers" && !custodyWallets) return t("Shared.SharedComponents.loading");
    // Organization lists its own wallets, so an address that is none of them may be a customer's.
    return scope === "organization" && walletOptions.length > 0 && isAddress(text)
      ? t("DashboardEarn.activity.walletNotOrganization")
      : undefined;
  };
  const sections: FilterMenuSection[] = [
    {
      id: "direction",
      label: t("DashboardEarn.activity.direction"),
      value: query.kind && t(DIRECTION_LABELS[query.kind]),
      content: (
        <FilterMenuOptions
          anyLabel={anyLabel}
          onChange={(value) =>
            onQueryChange({ kind: OPERATION_KINDS.find((kind) => kind === value) })
          }
          options={OPERATION_KINDS.map((value) => ({ value, label: t(DIRECTION_LABELS[value]) }))}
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
    {
      id: "wallet",
      label: t("DashboardEarn.activity.wallet"),
      value: walletOptions.find(({ value }) => value === wallet)?.label,
      content: (
        <FilterMenuSearchOptions
          anyLabel={anyLabel}
          emptyLabel={noWalletLabel}
          onChange={(value) =>
            onQueryChange({ wallet: value === undefined ? undefined : earnActivityWallet(value) })
          }
          options={walletOptions}
          queryOption={(text) => pastedActivityWallet(text, scope, custodyWallets)}
          searchPlaceholder={t("DashboardEarn.activity.walletSearch")}
          value={wallet}
        />
      ),
    },
  ];
  return (
    <ListToolbar
      filters={
        <FilterMenu
          label={t("Shared.SharedComponents.filter")}
          searchPlaceholder={t("Shared.SharedComponents.filterBy")}
          sections={sections}
        />
      }
    >
      <Button asChild variant="outline" size="sm" className="ml-auto shrink-0">
        <Link href={href(scopedHref(ACTIVITY_HREF, scope))}>
          {t("Shared.dashboardShell.viewAllActivity")}
        </Link>
      </Button>
    </ListToolbar>
  );
}

/** What an Activity row opens; a plain row has none. */
const earnRowTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("review") }),
  z.object({ kind: z.literal("transaction"), movementId: z.string() }),
  z.object({
    kind: z.literal("strategy"),
    record: z.object({ id: z.string(), name: z.string() }),
  }),
]);
type EarnRowTarget = z.infer<typeof earnRowTargetSchema>;

/**
 * Active custody movements open their review. Recorded movements open their
 * transaction. If a custody transaction expired or failed before SDP
 * recorded it, the review still has the reason.
 */
function earnRowTarget(row: EarnActivityRow, canReview: boolean): EarnRowTarget | null {
  const { operation } = row;
  if (!isEarnOperationTerminal(operation) && canReview) return { kind: "review" };
  if (operation.resourceRef?.kind === "earn.movement") {
    return { kind: "transaction", movementId: operation.resourceRef.id };
  }
  if (operation.result?.movementId) {
    return { kind: "transaction", movementId: operation.result.movementId };
  }
  if (operation.status === "failed" && canReview) return { kind: "review" };
  return row.record ? { kind: "strategy", record: row.record } : null;
}

/** The row's movement cell, as the button or link its target calls for. */
function EarnActivityRowOpener({
  onReview,
  row,
  target,
}: {
  onReview: (operation: Operation) => void;
  row: EarnActivityRow;
  target: EarnRowTarget | null;
}) {
  const t = useTranslations();
  const scope = useActivityScope();
  const href = useProjectHref();
  const { operation } = row;
  const identity = <EarnRowIdentity asset={row.asset} detail={null} name={row.direction} />;
  const movement = [row.direction, row.name].filter(Boolean).join(", ");
  const className = cn(DASHBOARD_TABLE_ROW_LINK.link, "block w-full min-w-0 text-left");
  if (target === null) return identity;
  switch (target.kind) {
    case "review":
      return (
        <button
          aria-haspopup="dialog"
          aria-label={t("DashboardEarn.activity.review", { movement })}
          className={className}
          data-earn-activity-row={operation.id}
          onClick={() => onReview(operation)}
          type="button"
        >
          {identity}
        </button>
      );
    case "transaction":
      return (
        <Link
          aria-label={t("DashboardEarn.activity.openTransaction", { movement })}
          className={className}
          data-earn-activity-row={operation.id}
          href={href(scopedHref(transactionHref(target.movementId), scope))}
          prefetch={false}
        >
          {identity}
        </Link>
      );
    case "strategy":
      return (
        <Link
          aria-label={t("DashboardEarn.activity.openStrategy", { name: target.record.name })}
          className={className}
          data-earn-activity-row={operation.id}
          href={href(earnStrategyHref(target.record.id))}
          prefetch={false}
        >
          {identity}
        </Link>
      );
    default:
      return assertNever(target);
  }
}

/**
 * What a row moved, its note beneath. A number stays whole: one wider than a narrow column runs
 * into the gap on its left. A figure with no space in it, as dollars are, never wraps, or its sign
 * would sit alone.
 */
function EarnActivityAmount({ amount }: { amount: EarnMovementAmount }) {
  return (
    <>
      <span className={cn("flex justify-end", amount.figure.includes(" ") && "whitespace-normal")}>
        {amount.figure}
      </span>
      {amount.note ? (
        <span className="flex justify-end whitespace-pre-line text-tertiary">{amount.note}</span>
      ) : null}
      {amount.spokenNote ? <span className="sr-only">{amount.spokenNote}</span> : null}
    </>
  );
}

/** Customer failures stay in Activity, outside the custody review flow. */
function CustomerFailureStatus({ label, reason }: { label: string; reason: string }) {
  return (
    <Popover.Root>
      <Popover.Trigger
        className={cn(
          EARN_ROW_CONTROL,
          "min-h-6 cursor-pointer text-inherit underline decoration-dotted underline-offset-4 focus-visible:ring-2 focus-visible:ring-border-strong"
        )}
      >
        {label}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-50" sideOffset={4}>
          <Popover.Popup
            aria-label={label}
            className="max-w-64 rounded-lg border border-border-default bg-surface-raised p-3 text-meta text-primary shadow-md"
          >
            <Popover.Description className="wrap-anywhere">{reason}</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Phones show the same status control under Amount as wide tables show in Status. */
function EarnActivityAmountAndStatus({
  row,
  canReview,
}: {
  row: EarnActivityRow;
  canReview: boolean;
}) {
  const failure = row.operation.status === "failed" && !canReview ? row.reason : undefined;
  const status = failure ? (
    <CustomerFailureStatus label={row.status.label} reason={failure} />
  ) : (
    row.status.label
  );
  return (
    <>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          HOLDINGS_MOVEMENT_COLUMNS.amount,
          "text-primary tabular-nums"
        )}
      >
        <EarnActivityAmount amount={row.amount} />
        {/* Use the gap between columns before wrapping the status on phones. */}
        <StatusText className="-ml-6 block whitespace-normal @2xl:hidden" tone={row.status.tone}>
          {status}
        </StatusText>
      </TableCell>
      <TableCell
        className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_MOVEMENT_COLUMNS.status)}
        title={failure ? undefined : row.reason}
      >
        <StatusText className="-mr-4 block whitespace-normal" tone={row.status.tone}>
          {status}
        </StatusText>
      </TableCell>
    </>
  );
}

/**
 * One movement with its amount, status, wallet and start time in UTC.
 * The row opens the review or record selected by `earnRowTarget`.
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
  const locale = useLocale();
  const anchorRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!linked) return;
    anchorRef.current?.scrollIntoView({ block: "center" });
  }, [linked]);
  const { operation } = row;
  const canReview = canReviewInTreasury(operation, useActivityScope());
  const target = earnRowTarget(row, canReview);
  const time = formatDateTime(locale, "UTC", operation.createdAt);
  const wallet = row.walletTarget ? (
    <DashboardIdentity target={row.walletTarget} copyAddress={row.address}>
      {row.wallet}
    </DashboardIdentity>
  ) : (
    row.wallet
  );
  const strategy = row.record ? (
    <DashboardIdentity target={{ kind: "strategy", id: row.record.id }}>
      {row.name ?? row.record.name}
    </DashboardIdentity>
  ) : (
    (row.name ?? "—")
  );
  return (
    <TableRow
      aria-current={linked ? "true" : undefined}
      className={cn(
        target !== null && DASHBOARD_TABLE_ROW_LINK.row,
        // The linked row takes the rail's wash.
        linked && "bg-primary/4"
      )}
      data-earn-movement-id={operation.id}
    >
      <TableCell className={cn(PAYMENTS_TABLE_CELL, HOLDINGS_MOVEMENT_COLUMNS.movement)}>
        <span className="block min-w-0" ref={anchorRef}>
          <EarnActivityRowOpener onReview={onReview} row={row} target={target} />
          <span
            className={cn("block truncate text-tertiary @3xl:hidden", row.asset && "pl-9")}
            title={row.name}
          >
            {strategy}
          </span>
          {row.walletTarget && (
            <span
              className={cn(
                "block wrap-anywhere text-meta text-secondary @2xl:hidden",
                row.asset && "pl-9"
              )}
              title={row.address}
            >
              {wallet}
            </span>
          )}
        </span>
      </TableCell>
      <EarnActivityAmountAndStatus row={row} canReview={canReview} />
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          HOLDINGS_MOVEMENT_COLUMNS.strategy,
          "truncate text-secondary"
        )}
        title={row.name}
      >
        {strategy}
      </TableCell>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          HOLDINGS_MOVEMENT_COLUMNS.wallet,
          "truncate text-secondary"
        )}
        title={row.address ?? row.wallet}
      >
        {wallet}
      </TableCell>
      <TableCell
        className={cn(
          PAYMENTS_TABLE_CELL,
          HOLDINGS_MOVEMENT_COLUMNS.created,
          "text-secondary tabular-nums"
        )}
      >
        <time className="whitespace-normal" dateTime={operation.createdAt}>
          {time}
        </time>
      </TableCell>
    </TableRow>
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
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.strategy)}>
              {t("DashboardEarn.activity.strategy")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.wallet)}>
              {t("DashboardEarn.activity.wallet")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, HOLDINGS_MOVEMENT_COLUMNS.created)}>
              {t("DashboardEarn.activity.createdUtc")}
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
 * Where Load more reads from: a filter's own history, or the feed's for no filter. An in-flight
 * word reads the feed's active set, which is whole, so it has nothing older.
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
      waiting: history.isRefreshing,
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

/** Nothing matching or a failed read sits in the middle of the footprint. */
const EARN_ACTIVITY_CENTERED = "flex flex-1 flex-col justify-center";
const EARN_ACTIVITY_NOTHING_YET = "mt-3 md:mt-11";

const EARN_ACTIVITY_EMPTY = {
  organization: {
    description: "DashboardEarn.activity.emptyOrganizationLine",
    action: "DashboardEarn.activity.viewStrategies",
    tab: "strategies",
  },
  customers: {
    description: "DashboardEarn.activity.emptyCustomersLine",
    action: "DashboardMarkets.customers.openEmbed",
    tab: "integration",
  },
  all: {
    description: "DashboardEarn.activity.emptyAllLine",
    action: "DashboardEarn.activity.viewStrategies",
    tab: "strategies",
  },
} as const satisfies Record<
  ActivityScope,
  { description: MessageKey; action: MessageKey; tab: EarnTabId }
>;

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
  const href = useProjectHref();
  const empty = EARN_ACTIVITY_EMPTY[useActivityScope()];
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
        description={t("DashboardEarn.activity.noMatchDropFilter")}
        message={t("DashboardEarn.activity.noMatchTitle")}
      />
    );
  }
  return (
    <ListEmptyState
      action={
        <Button asChild>
          <DashboardTabLink href={href(earnTabHref(empty.tab))}>{t(empty.action)}</DashboardTabLink>
        </Button>
      }
      description={t(empty.description)}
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
  nothingYet,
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
  nothingYet: boolean;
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
      <div className={nothingYet ? EARN_ACTIVITY_NOTHING_YET : EARN_ACTIVITY_CENTERED}>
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
  /**
   * The movement a "View in Earn" link opened Activity on (`useEarnActivityLink`): the list
   * clears its Filter, turns to the row's page and marks it.
   */
  link: EarnActivityLink;
  /** Opens active custody work or a failure without a recorded movement. */
  onReview: (operation: Operation) => void;
  positions?: readonly EarnVaultPosition[];
  /** The project's own shelf: the strategies the Filter offers. */
  shelf?: readonly Pick<EarnStrategy, "id" | "name">[];
  shelfFailed?: boolean;
  /** Every strategy the workspace read, to name a row and open its record. */
  strategies?: readonly EarnStrategy[];
  /** The custody wallets, to name a row's wallet and offer it in the Filter. */
  wallets?: readonly EarnFundingWallet[];
  /** Their read failed, so the Filter waits for none it has not read. */
  walletsFailed?: boolean;
}

/** A scoped read determines membership. All may refresh its custody rows
 * with newer observations, without adding unrelated feed rows to the page. */
function activityOperations(
  scope: ActivityScope,
  feed: Pick<ReturnType<typeof useEarnOperations>, "operations" | "ended">,
  history: readonly Operation[],
  linked: Operation | undefined
) {
  const link = linked ? [linked] : [];
  switch (scope) {
    case "customers":
      return mergeOperations(history, link);
    case "all": {
      const ids = new Set(history.map(({ id }) => id));
      if (linked) ids.add(linked.id);
      const onPage = (operation: Operation) => ids.has(operation.id);
      return mergeOperations(
        history,
        link,
        feed.operations?.filter(onPage) ?? [],
        feed.ended?.filter(onPage) ?? []
      );
    }
    case "organization":
      return mergeOperations(
        feed.operations ?? [],
        feed.ended ?? [],
        history.filter(isEarnOperationTerminal),
        link
      );
    default:
      return assertNever(scope);
  }
}

/**
 * What a query reads and lists: the feed answers no filter and an in-flight word whole, and any
 * other filter reads its own history and active ids. Every row is worked out once per read,
 * newest first, with the linked operation placed by date.
 */
function useEarnActivityRows(
  feed: ReturnType<typeof useEarnOperations>,
  query: EarnMovementQuery,
  linked: Operation | undefined,
  {
    positions,
    strategies,
    wallets,
  }: Pick<EarnMovementsProps, "positions" | "strategies" | "wallets">
) {
  const t = useTranslations();
  const locale = useLocale();
  const scope = useActivityScope();
  const reads = earnMovementReads(query, scope);
  const history = useEarnMovementHistory(reads.history);
  const active = useEarnActiveMovementIds(reads.active, feed.activeIds);
  const listedIds = useMemo(
    () => new Set([...(active.ids ?? []), ...(history.operations ?? []).map(({ id }) => id)]),
    [active.ids, history.operations]
  );
  const walletById = useMemo(
    () => new Map(wallets?.map((wallet) => [wallet.id, wallet] as const)),
    [wallets]
  );
  const described = useMemo(() => {
    const loaded = activityOperations(
      scope,
      { operations: feed.operations, ended: feed.ended },
      history.operations ?? [],
      linked
    );
    return loaded.filter(isEarnMovement).map((operation) =>
      earnActivityRow(operation, {
        operations: feed.operations,
        strategies,
        positions,
        walletById,
        locale,
        t,
      })
    );
  }, [
    scope,
    feed.ended,
    feed.operations,
    history.operations,
    linked,
    locale,
    positions,
    strategies,
    t,
    walletById,
  ]);
  const owners = useEarnActivityOwners(described);
  const listed = reads.never
    ? []
    : described.filter(({ operation }) => matchesEarnMovementQuery(operation, query, listedIds));
  return {
    reads,
    history,
    listed,
    owners,
    filterFailed: history.error !== undefined || active.error !== undefined,
    filterLoading:
      history.isLoading ||
      (reads.active !== null &&
        feed.activeIds !== undefined &&
        active.ids === undefined &&
        active.error === undefined),
  };
}

/**
 * Earn's Activity: every movement, newest first, 25 a page, narrowed by Filter (Direction, Status,
 * Strategy, Wallet). The shared feed holds all active work and the newest history, and polls it;
 * a filter reads its history from the API a page at a time and a strategy's or wallet's active
 * ids once per change in the feed, never on a timer, so the list stays one batched poll. A row's
 * word comes from the feed's projection, never from the stored status a read matched.
 *
 * A "View in Earn" link clears the filter, turns to its row's page, marks it and scrolls it into
 * view; a row the feed has not loaded goes by date. The workspace reads the link and opens its
 * review.
 */
export function EarnMovements(props: EarnMovementsProps) {
  const scope = useActivityScope();
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ActivityScopePicker
        value={scope}
        onChange={(next) =>
          replaceDashboardSearchParams({
            ...earnActivityParams({}),
            scope: next === "organization" ? null : next,
          })
        }
      />
      <ScopedMovements key={`${scope}:${props.link.movementId ?? ""}`} {...props} />
    </div>
  );
}

/**
 * One scope's movements under the Filter and page its URL holds. A strategy or wallet named there
 * is checked against what the Filter offers first: until its list is read nothing is listed, so no
 * movement shows unfiltered, and nothing is asked of the API for a filter it may have to drop.
 */
function ScopedMovements(props: EarnMovementsProps) {
  const t = useTranslations();
  const scope = useActivityScope();
  const { searchParams } = useDashboardUrlState();
  const { shelf, shelfFailed, wallets, walletsFailed } = props;
  const url = useMemo(
    () => readEarnActivityParams(searchParams, { scope, shelf, wallets }),
    [scope, searchParams, shelf, wallets]
  );
  if (url.waitingFor === null) return <EarnMovementList {...props} url={url} />;
  const failed = url.waitingFor === "shelf" ? shelfFailed : walletsFailed;
  return failed ? (
    <Callout variant="warning">{t("DashboardEarn.activity.readFailed")}</Callout>
  ) : (
    <EarnMovementsSkeleton />
  );
}

/** The movements the URL's Filter lists, a page at a time, with the controls that change it. */
function EarnMovementList({
  link,
  onReview,
  positions,
  shelf,
  strategies,
  url: { query, page: initialPage, landing, retired },
  wallets,
  walletsFailed,
}: EarnMovementsProps & { url: EarnActivityUrl }) {
  const t = useTranslations();
  const locale = useLocale();
  const scope = useActivityScope();
  const treasury = scope === "organization";
  const feed = useEarnOperations();
  // Organization lists the feed; Customers and All list a read of their own.
  const feedRead = !treasury || feed.operations !== undefined;
  const { reads, history, listed, owners, filterFailed, filterLoading } = useEarnActivityRows(
    feed,
    query,
    link.operation,
    { positions, strategies, wallets }
  );
  const linkedIds = new Set(
    listed
      .filter(
        ({ operation }) =>
          isLinkedMovement(operation, link.movementId) || operation.id === link.operation?.id
      )
      .map(({ operation }) => operation.id)
  );
  const ready = feedRead && !filterLoading && !filterFailed;
  const { page, pageCount, visible, setPage, reset } = usePagedList(
    listed,
    EARN_MOVEMENTS_PAGE_SIZE,
    {
      initialPage,
      clampRequest: ready,
      restart: feed.refreshes,
      landing: {
        key: landing ? link.movementId : null,
        index: listed.findIndex(({ operation }) => linkedIds.has(operation.id)),
      },
    }
  );

  // Synchronize the browser entry with the page actually shown. A spent movement
  // stays highlighted, but returning to its row must never clear later filters.
  const landed = landing && visible.some(({ operation }) => linkedIds.has(operation.id));
  useEffect(() => {
    if (!ready || (landing && !landed)) return;
    replaceDashboardSearchParams(
      landed ? earnActivityParams({}, page) : { ...retired, activityPage: activityPageParam(page) }
    );
  }, [ready, landing, landed, retired, page]);

  const strategyOptions = useMemo(() => {
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    const byId = new Map(shelf?.map(({ id, name }) => [id, { value: id, label: name }] as const));
    return [...byId.values()].sort((left, right) => collator.compare(left.label, right.label));
  }, [locale, shelf]);

  if (!feedRead && !feed.error) return <EarnMovementsSkeleton />;

  const changeQuery = (next: EarnMovementQuery) => {
    reset();
    replaceDashboardSearchParams(earnActivityParams(next));
  };
  const changePage = (next: number) => {
    setPage(next);
    replaceDashboardSearchParams(earnActivityParams(query, next));
  };
  const older = earnActivityOlder(reads, query, history, feed);
  const queryActive = isEarnMovementQueryActive(query);
  // Nothing has moved yet, so there is nothing to narrow. A failed filtered read needs a query.
  const nothingYet = listed.length === 0 && !queryActive && older?.hasMore !== true;

  return (
    <div className={HOLDINGS_MOVEMENTS_BODY} data-earn-activity>
      {feedRead && !nothingYet ? (
        <EarnActivityToolbar
          onQueryChange={(change) => changeQuery({ ...query, ...change })}
          owners={owners}
          query={query}
          strategyOptions={strategyOptions}
          wallets={wallets}
          walletsFailed={walletsFailed}
        />
      ) : null}
      {treasury && feedRead && feed.error ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
      <EarnActivityBody
        failed={!feedRead}
        filterFailed={filterFailed}
        filterLoading={filterLoading}
        linkedIds={linkedIds}
        nothingYet={nothingYet}
        older={older}
        onClear={() => changeQuery({})}
        onReview={onReview}
        paging={{ page, pageCount, setPage: changePage }}
        queryActive={queryActive}
        rows={visible}
        total={listed.length}
      />
    </div>
  );
}
