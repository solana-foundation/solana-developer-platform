import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import { decimalScale, formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import type { EarnCachedVaultComposition } from "@sdp/types/earn-composition";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import {
  sortByOptionalDecimal,
  sumDecimalStrings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import type { EarnVaultDepositAvailability } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import {
  type EarnMovement,
  type EarnMovementWord,
  earnMovementStatus,
  earnWithdrawalPositionIds,
  isCancellingExit,
  isEarnMovement,
  isEarnMovementInFlight,
  isPendingExit,
  movementSettlement,
  movementTokenAmount,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-movement-status";
import { pendingExitAmount } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import {
  earnStrategyRateValue,
  earnStrategyReferenceKey,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import {
  type EarnVaultTotal,
  totalEarnVaultHoldings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import {
  type HoldingsAllocationPosition,
  hasPendingExit,
  holdingsEarnedPending,
  isOpenVaultPosition,
  strategyPositionValue,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-allocation";
import {
  type HoldingsStrategy,
  strategyTvlUsd,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import {
  type StrategyCompositionRow,
  strategyCompositionRows,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-composition";

/**
 * A strategy's record page as pure data: the strategy the URL names, where it stands, what the
 * project holds in it and the facts its details list, each worked out once from reads the page
 * already shares with Strategies. No "use client" directive: nothing here renders.
 *
 * Every figure is a `RecordFigure`, so the view states why one is missing in words (refreshing,
 * Could not read, Not published) and never draws a missing figure as a zero or a dash.
 */

/** A figure the record states, or why it states none. */
export type RecordFigure<Value> =
  | { readonly kind: "value"; readonly value: Value }
  /** On its way: a read in flight or a settlement the API still withholds. Drawn refreshing. */
  | { readonly kind: "pending" }
  /** A read failed, or the figure cannot be certified from what was read. */
  | { readonly kind: "unread" }
  /** Withheld while a movement waits on its provider, which can take days. Drawn still. */
  | { readonly kind: "settling" }
  /** The provider publishes none. */
  | { readonly kind: "unpublished" };

const PENDING = { kind: "pending" } as const;
const UNREAD = { kind: "unread" } as const;
const SETTLING = { kind: "settling" } as const;
const UNPUBLISHED = { kind: "unpublished" } as const;

function figure<Value>(value: Value): RecordFigure<Value> {
  return { kind: "value", value };
}

/** An amount in one mint: a decimal string, signed where the figure can be negative. */
export interface RecordAmount {
  readonly mint: string;
  readonly value: string;
}

/** Where the strategy a record's URL names stands among the shelves the project reads. */
export type StrategyRecordLookup =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "not_found" }
  | { readonly kind: "found"; readonly strategy: HoldingsStrategy };

/**
 * Finds the strategy a record names on the shelves the project reads: its own and, for a sandbox
 * project, the mainnet preview. A strategy any shelf returned is found whatever another shelf
 * still reads; it is missing only once every shelf has answered, and unread while one failed.
 *
 * @param strategyId - The strategy id from the URL.
 * @param shelves - Each shelf's last answer (`lastReadStrategies`, kept while a later read of it
 *   fails, so a refresh error never takes the record's way out of a position), and whether any
 *   shelf still reads or failed.
 * @returns The strategy, or why the record cannot show one yet.
 */
export function findRecordStrategy(
  strategyId: string,
  shelves: {
    strategies: readonly HoldingsStrategy[] | undefined;
    loading: boolean;
    failed: boolean;
  }
): StrategyRecordLookup {
  const strategy = shelves.strategies?.find(({ id }) => id === strategyId);
  if (strategy !== undefined) return { kind: "found", strategy };
  if (shelves.loading) return { kind: "loading" };
  if (shelves.failed) return { kind: "failed" };
  return { kind: "not_found" };
}

/** A position as the record reads it: the custody holding and its ledger figures. */
export interface StrategyRecordPositionInput extends HoldingsAllocationPosition {
  id: string;
  provider: string;
  providerReference: string;
  createdAt: string | null;
  periodStartedAt?: string;
  costBasis: string | null;
  earned: string | null;
}

/** One wallet's part of the position, as By wallet lists it. */
export interface StrategyRecordWallet {
  readonly walletId: string;
  readonly value: RecordFigure<string>;
  /** Earned in it to date, signed; undefined drops the clause. */
  readonly earned: string | undefined;
  /** When its first open position began; undefined while a discovered holding's date is unknown. */
  readonly since: string | undefined;
  /** Deposits on their way into it, one amount per mint. */
  readonly incoming: readonly RecordAmount[];
}

/** What the project holds in the strategy, as the Position block reads it. */
export interface StrategyRecordPosition {
  /** The deposit token every figure is in; undefined while no open position names it. */
  readonly tokenMint: string | undefined;
  readonly value: RecordFigure<string>;
  /** Signed: a loss is negative. */
  readonly earned: RecordFigure<string>;
  /** Net principal (`costBasis`), signed: negative once payouts exceed deposits. */
  readonly deposited: RecordFigure<string>;
  readonly shares: RecordFigure<string>;
  /** Largest first; By wallet shows only when there are two or more. */
  readonly wallets: readonly StrategyRecordWallet[];
}

/** What the project holds in the strategy, or why the record cannot say. */
export type StrategyRecordHoldings =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "none" }
  | { readonly kind: "held"; readonly position: StrategyRecordPosition };

/** Where the strategy stands for this project, as its state band says. */
export type StrategyRecordState =
  | {
      readonly kind: "withdrawing";
      /** Withdrawals under way. */
      readonly count: number;
      /** How the newest one reads in every list. */
      readonly word: EarnMovementWord;
      /** What they take out, asked or quoted, when every one has an amount in one mint. */
      readonly amount: RecordAmount | undefined;
    }
  | { readonly kind: "active" }
  | { readonly kind: "open" }
  | {
      readonly kind: "closed";
      readonly availability: Exclude<EarnVaultDepositAvailability, "available">;
    };

/** The reads a record's holdings come from, all shared with Strategies. */
export interface StrategyRecordReads {
  /** The custody positions read; undefined while unread or failed. */
  positions: readonly StrategyRecordPositionInput[] | undefined;
  positionsError: boolean;
  /** The latest read's summary; undefined while a targeted read withholds it. */
  summary:
    | Pick<EarnCorePositionSummary, "costBasisCoverage" | "totalsByStrategy" | "totalsByToken">
    | undefined;
  /** The last summary a full read certified, while `summary` is withheld. */
  lastCertifiedSummary?: Pick<
    EarnCorePositionSummary,
    "costBasisCoverage" | "totalsByStrategy" | "totalsByToken"
  >;
  /** Strategies SDP moved money in since the summary was read (`useHoldingsSummary`). */
  movingStrategyKeys: ReadonlySet<string>;
  /** Strategies a custody movement waits on its provider in (`useHoldingsSummary`). */
  settlingStrategyKeys: ReadonlySet<string>;
  /** The allocation's witness of shares no position records; undefined when unavailable. */
  unrecordedShareMints: ReadonlySet<string> | undefined;
  /** Whether the witness is unavailable only because a read is still in flight. */
  witnessPending: boolean;
  /** Balances settle after a movement, so position figures wait (`balancesRefreshing`). */
  refreshing: boolean;
  /** The shared operations feed, newest first; undefined while it loads. */
  operations: readonly Operation[] | undefined;
  /** Whether the feed has yet to answer (no read, no error), so the movements it names are unknown. */
  feedPending: boolean;
}

/** The holding the record's strategy names, matched by provider and reference. */
function inStrategy(
  strategy: Pick<HoldingsStrategy, "provider" | "providerReference">,
  position: Pick<StrategyRecordPositionInput, "provider" | "providerReference">
): boolean {
  return (
    earnStrategyReferenceKey(position.provider, position.providerReference) ===
    earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
  );
}

/**
 * The positions the read holds in the strategy, closed and escrowed ones included.
 *
 * @param strategy - The record's strategy.
 * @param positions - The custody positions read; undefined while unread.
 * @returns Those matching the strategy's provider and reference.
 */
export function strategyRecordPositions<
  Position extends Pick<StrategyRecordPositionInput, "provider" | "providerReference">,
>(
  strategy: Pick<HoldingsStrategy, "provider" | "providerReference">,
  positions: readonly Position[] | undefined
): Position[] {
  return (positions ?? []).filter((position) => inStrategy(strategy, position));
}

/**
 * Whether a withdrawal moves the project's own holding in the strategy: it names a position the
 * read holds there, or SDP recorded it against the strategy from a custody wallet. A customer's
 * withdrawal from their own wallet is never the project's.
 */
function isStrategyCustodyWithdrawal(
  operation: Operation,
  strategy: Pick<HoldingsStrategy, "id">,
  positionIds: ReadonlySet<string>
): boolean {
  if (operation.kind !== "earn.withdraw") return false;
  if (earnWithdrawalPositionIds(operation).some((id) => positionIds.has(id))) return true;
  const result = operation.result;
  return result?.strategyId === strategy.id && "walletId" in result.source;
}

/**
 * The withdrawals under way out of the project's holding in the strategy, newest first: each one
 * naming a position the strategy holds, open or escrowed, or recorded against the strategy from a
 * custody wallet.
 *
 * @param operations - The shared feed.
 * @param strategy - The record's strategy.
 * @param positionIds - Every position the read holds in the strategy, closed included.
 * @returns The in-flight withdrawals.
 */
export function strategyRecordWithdrawals(
  operations: readonly Operation[] | undefined,
  strategy: Pick<HoldingsStrategy, "id">,
  positionIds: ReadonlySet<string>
): EarnMovement[] {
  return (operations ?? []).filter(
    (operation): operation is EarnMovement =>
      isEarnMovementInFlight(operation) &&
      isStrategyCustodyWithdrawal(operation, strategy, positionIds)
  );
}

/** Where a pending withdrawal stands, as the record's Withdrawal requests block says. */
export type StrategyRecordRequestState =
  /** Its payment window ended unpaid (`expired_cancelable`), so it is there to cancel. */
  | "ready"
  /** Its provider holds it and has not paid (`isPendingExit`). */
  | "waiting"
  /**
   * It closed with no outcome SDP could identify yet (`closed_or_unknown`): paid or returned,
   * so the record promises neither.
   */
  | "checking"
  /** It is being cancelled (`isCancellingExit`). */
  | "returning"
  /** It was cancelled, with no payout. */
  | "returned";

/** The order the block lists requests in: the one that needs someone first. */
const REQUEST_STATE_ORDER: readonly StrategyRecordRequestState[] = [
  "ready",
  "waiting",
  "checking",
  "returning",
  "returned",
];

/** One withdrawal the provider holds, or held, out of the project's holding in the strategy. */
export interface StrategyRecordRequest {
  readonly operation: Operation;
  readonly state: StrategyRecordRequestState;
  /** The custody wallet it pays into: the source SDP recorded, else its position's wallet. */
  readonly walletId: string | undefined;
  /**
   * The date its line names: when payment can start (waiting), when the payment window ended
   * (ready) or when it was asked (returned). Undefined until SDP observes the request.
   */
  readonly date: string | undefined;
}

/**
 * A request's state: its own last recorded status while its withdrawal settles, as the API
 * projects it (`result.withdrawalRequest`), never a deadline compared with a clock.
 */
function providerRequestState(operation: Operation): StrategyRecordRequestState | undefined {
  if (!isPendingExit(operation)) {
    return isEarnMovement(operation) && movementSettlement(operation) === "returned"
      ? "returned"
      : undefined;
  }
  if (isCancellingExit(operation)) return "returning";
  switch (operation.result?.withdrawalRequest?.status) {
    case "expired_cancelable":
      return "ready";
    case "cancelling":
      return "returning";
    case "closed_or_unknown":
      return "checking";
    default:
      return "waiting";
  }
}

/** The date a request's line names in its state, undefined while SDP has not observed it. */
function providerRequestDate(
  operation: Operation,
  state: StrategyRecordRequestState
): string | undefined {
  const request = operation.result?.withdrawalRequest;
  switch (state) {
    case "waiting":
      return request?.paymentCanStartAt ?? undefined;
    case "ready":
      return request?.sharesRecoverableAfter ?? undefined;
    case "checking":
    case "returning":
      return undefined;
    case "returned":
      return operation.createdAt;
    default: {
      const exhaustive: never = state;
      throw new Error(`Unhandled request state: ${String(exhaustive)}`);
    }
  }
}

/**
 * The withdrawals the provider holds, or held, out of the project's holding in the strategy: one
 * whose payment window ended unpaid first, then those waiting on payment, those whose outcome SDP
 * is still checking, those being cancelled and those cancelled, each newest first.
 *
 * @param operations - The shared feed's operations and the ones it watched end.
 * @param strategy - The record's strategy.
 * @param positions - Every position the read holds in the strategy, closed included.
 * @returns The requests, none while the feed has not read.
 */
export function strategyRecordRequests(
  operations: readonly Operation[] | undefined,
  strategy: Pick<HoldingsStrategy, "id">,
  positions: readonly Pick<StrategyRecordPositionInput, "id" | "custodyWalletId">[]
): StrategyRecordRequest[] {
  const walletByPosition = new Map(
    positions.map(({ id, custodyWalletId }) => [id, custodyWalletId])
  );
  const positionIds = new Set(walletByPosition.keys());
  const requests: StrategyRecordRequest[] = [];
  for (const operation of operations ?? []) {
    if (!isStrategyCustodyWithdrawal(operation, strategy, positionIds)) continue;
    const state = providerRequestState(operation);
    if (state === undefined) continue;
    const source = operation.result?.source;
    const walletId =
      source !== undefined && "walletId" in source
        ? source.walletId
        : earnWithdrawalPositionIds(operation)
            .map((id) => walletByPosition.get(id))
            .find((id) => id !== undefined);
    requests.push({ operation, state, walletId, date: providerRequestDate(operation, state) });
  }
  // A stable sort keeps the feed's newest-first order within each state.
  return requests.sort(
    (left, right) =>
      REQUEST_STATE_ORDER.indexOf(left.state) - REQUEST_STATE_ORDER.indexOf(right.state)
  );
}

/** One total per mint, in the order the mints first appear; undefined on a malformed amount. */
function amountsByMint(amounts: readonly RecordAmount[]): RecordAmount[] | undefined {
  const byMint = new Map<string, string[]>();
  for (const { mint, value } of amounts) {
    const values = byMint.get(mint);
    if (values) values.push(value);
    else byMint.set(mint, [value]);
  }
  const totals: RecordAmount[] = [];
  for (const [mint, values] of byMint) {
    const value = sumDecimalStrings(values);
    if (value === undefined) return undefined;
    totals.push({ mint, value });
  }
  return totals;
}

/**
 * The deposits on their way into the strategy from this project's custody wallets, by wallet:
 * queued, signing, confirming or settling with the provider, one amount per mint.
 *
 * @param operations - The shared feed.
 * @param strategy - The record's strategy.
 * @returns Each wallet's incoming amounts, and the total across wallets.
 */
export function strategyRecordIncoming(
  operations: readonly Operation[] | undefined,
  strategy: Pick<HoldingsStrategy, "id">
): { byWallet: ReadonlyMap<string, readonly RecordAmount[]>; total: readonly RecordAmount[] } {
  const asked = new Map<string, RecordAmount[]>();
  for (const operation of operations ?? []) {
    const { intent } = operation;
    if (
      intent.kind !== "earn.deposit" ||
      intent.strategyId !== strategy.id ||
      !("walletId" in intent.source) ||
      !isEarnMovementInFlight(operation)
    ) {
      continue;
    }
    const amounts = asked.get(intent.source.walletId);
    if (amounts) amounts.push(intent.amount);
    else asked.set(intent.source.walletId, [intent.amount]);
  }
  const byWallet = new Map<string, readonly RecordAmount[]>();
  for (const [walletId, amounts] of asked) {
    const totals = amountsByMint(amounts);
    if (totals) byWallet.set(walletId, totals);
  }
  return { byWallet, total: amountsByMint([...byWallet.values()].flat()) ?? [] };
}

/** The earliest of the dates given, undefined when any is unknown or none is given. */
function earliestDate(dates: readonly (string | null)[]): string | undefined {
  let earliest: string | undefined;
  for (const date of dates) {
    if (date === null || Number.isNaN(Date.parse(date))) return undefined;
    if (earliest === undefined || Date.parse(date) < Date.parse(earliest)) earliest = date;
  }
  return earliest;
}

/** A signed sum of the earned figures given, undefined when any is null or malformed. */
function signedSum(values: readonly (string | null)[]): string | undefined {
  if (values.length === 0 || !values.every((value) => value !== null)) return undefined;
  return sumSignedDecimalAmounts(values);
}

/** A total as the record states it. */
function totalFigure(total: EarnVaultTotal): RecordFigure<string> {
  switch (total.kind) {
    case "known":
      return figure(total.value);
    case "awaitsPayout":
      return SETTLING;
    case "unread":
      return UNREAD;
    default: {
      const exhaustive: never = total;
      throw new Error(`Unhandled holdings total: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Each wallet's part of the open positions given, largest first, in one order while they refresh.
 *
 * @param positions - The strategy's open positions.
 * @param incoming - Deposits on their way, by wallet (`strategyRecordIncoming`).
 * @param refreshing - Whether balances still settle, so a value waits.
 * @returns One row per custody wallet.
 */
function recordWallets(
  positions: readonly StrategyRecordPositionInput[],
  incoming: ReadonlyMap<string, readonly RecordAmount[]>,
  refreshing: boolean
): StrategyRecordWallet[] {
  const byWallet = new Map<string, StrategyRecordPositionInput[]>();
  for (const position of positions) {
    const group = byWallet.get(position.custodyWalletId);
    if (group) group.push(position);
    else byWallet.set(position.custodyWalletId, [position]);
  }
  const wallets = [...byWallet].map(([walletId, held]) => ({
    walletId,
    held,
    total: totalEarnVaultHoldings(held),
  }));
  const largestFirst = sortByOptionalDecimal(
    wallets,
    ({ total }) => (total.kind === "known" ? total.value : undefined),
    "descending"
  );
  return largestFirst.map(({ walletId, held, total }) => ({
    walletId,
    value: refreshing ? PENDING : totalFigure(total),
    earned: refreshing ? undefined : signedSum(held.map((position) => position.earned)),
    since: earliestDate(held.map((position) => position.periodStartedAt ?? position.createdAt)),
    incoming: incoming.get(walletId) ?? [],
  }));
}

type StrategySummaryRead = Pick<
  EarnCorePositionSummary,
  "costBasisCoverage" | "totalsByStrategy" | "totalsByToken"
>;

/** The strategy's token total in its deposit token, from the summary given. */
function strategyTokenTotal(
  summary: StrategySummaryRead | undefined,
  strategy: Pick<HoldingsStrategy, "provider" | "providerReference">,
  tokenMint: string | undefined
) {
  if (tokenMint === undefined) return undefined;
  return summary?.totalsByStrategy
    .find((total) => inStrategy(strategy, total))
    ?.totalsByToken.find((total) => total.tokenMint === tokenMint);
}

/**
 * Net principal while a targeted read withholds the summary: the strategy's open positions' own
 * `costBasis`, which that read states fresh, summed (null while any one is). The summary's total is
 * the same sum, every claim on one holding included, so nothing moves when the next full read
 * lands. Earned waits for that read: the summary counts a holding two positions claim at its value
 * once, and the API holds earned back for 30 s after a movement anyway. Only where the last full
 * read covered every cost basis, since the next one states no total otherwise, and never while
 * balances still settle.
 */
function withheldCostBasis(
  reads: Pick<StrategyRecordReads, "summary" | "lastCertifiedSummary">,
  open: readonly StrategyRecordPositionInput[],
  tokenMint: string | undefined
): string | undefined {
  if (reads.summary !== undefined) return undefined;
  if (reads.lastCertifiedSummary?.costBasisCoverage !== "complete") return undefined;
  const held = open.filter((position) => position.tokenMint === tokenMint);
  return signedSum(held.map((position) => position.costBasis));
}

/**
 * Earned and net principal for the strategy, by the rule the summaries follow: a figure the
 * latest full read states (net principal also while a targeted read withholds it:
 * `withheldCostBasis`), else refreshing while the API withholds it only for a settlement
 * (`holdingsEarnedPending`), else unread. Neither is stated without a position its provider holds
 * (`hasPendingExit`), which the value beside them counts.
 */
function ledgerFigures(
  reads: Pick<
    StrategyRecordReads,
    | "summary"
    | "lastCertifiedSummary"
    | "movingStrategyKeys"
    | "settlingStrategyKeys"
    | "feedPending"
    | "positionsError"
    | "refreshing"
  >,
  strategy: Pick<HoldingsStrategy, "provider" | "providerReference">,
  open: readonly StrategyRecordPositionInput[],
  tokenMint: string | undefined
): { earned: RecordFigure<string>; deposited: RecordFigure<string> } {
  if (reads.positionsError) return { earned: UNREAD, deposited: UNREAD };
  if (reads.refreshing) return { earned: PENDING, deposited: PENDING };
  const total = hasPendingExit(open)
    ? undefined
    : strategyTokenTotal(reads.summary, strategy, tokenMint);
  const costBasis = total?.costBasis ?? withheldCostBasis(reads, open, tokenMint);
  const key = earnStrategyReferenceKey(strategy.provider, strategy.providerReference);
  const waiting = holdingsEarnedPending({
    summary: reads.summary,
    lastCertified: reads.lastCertifiedSummary,
    strategyKeys: new Set([key]),
    movingStrategyKeys: reads.movingStrategyKeys,
  });
  // The API withholds both while a movement is unsettled, and a provider can take days, so that
  // wait reads still, in words. Until the feed answers, no one can tell which wait it is.
  let fallback: RecordFigure<string> = UNREAD;
  if (waiting || reads.feedPending) fallback = PENDING;
  else if (reads.settlingStrategyKeys.has(key)) fallback = SETTLING;
  return {
    earned: total?.earned != null ? figure(total.earned) : fallback,
    deposited: costBasis != null ? figure(costBasis) : fallback,
  };
}

/**
 * What the project holds in the strategy: the open positions' value (`strategyPositionValue`, the
 * rule Strategies' rows and the overview's held rows share), earned and net principal from the
 * API's summary, the shares, and each wallet's part. A wallet holding the strategy's shares with
 * no position behind them still counts as held, with every figure it would make short unread.
 * Holding nothing is a claim of absence, so it needs the witness of unrecorded shares: while that
 * reads the holdings load, and without it they are unread.
 *
 * @param strategy - The record's strategy.
 * @param reads - The holdings reads.
 * @returns The holdings, or why the record cannot state them.
 */
export function strategyRecordHoldings(
  strategy: HoldingsStrategy,
  reads: StrategyRecordReads
): StrategyRecordHoldings {
  if (reads.positions === undefined) {
    return reads.positionsError ? { kind: "failed" } : { kind: "loading" };
  }
  const open = reads.positions.filter(
    (position) => inStrategy(strategy, position) && isOpenVaultPosition(position)
  );
  const position = strategyPositionValue(strategy, open, reads.unrecordedShareMints);
  const witnessed = position.unrecorded === true && reads.unrecordedShareMints !== undefined;
  if (position.count === 0 && !witnessed) {
    if (reads.unrecordedShareMints === undefined) {
      return reads.witnessPending ? { kind: "loading" } : { kind: "failed" };
    }
    return { kind: "none" };
  }

  const tokenMint = open[0]?.tokenMint;
  // Value and shares wait together: while balances settle, or while the witness still reads.
  const pending = reads.refreshing || (position.unrecorded && reads.witnessPending);
  let value: RecordFigure<string> = UNREAD;
  if (pending) value = PENDING;
  else if (position.awaitsPayout) value = SETTLING;
  else if (!position.unrecorded && position.value !== undefined) value = figure(position.value);

  const shareCounts = open.map((held) => held.shares);
  let shares: RecordFigure<string> = UNREAD;
  if (pending) shares = PENDING;
  else if (!position.unrecorded && shareCounts.every((count) => count !== undefined)) {
    const sum = sumDecimalStrings(shareCounts);
    if (sum !== undefined) shares = figure(sum);
  }

  const { byWallet } = strategyRecordIncoming(reads.operations, strategy);
  return {
    kind: "held",
    position: {
      tokenMint,
      value,
      shares,
      ...ledgerFigures(reads, strategy, open, tokenMint),
      wallets: position.unrecorded ? [] : recordWallets(open, byWallet, reads.refreshing),
    },
  };
}

/**
 * Where the strategy stands for the project, the state band's verdict: Withdrawing while a
 * withdrawal is under way out of it (an exit that escrowed every share included), Active while
 * the project holds it, else open to deposits or the reason it takes none.
 *
 * @param availability - The deposit verdict (`earnVaultDepositAvailability`).
 * @param holdings - What the project holds in it.
 * @param withdrawals - The withdrawals under way out of it (`strategyRecordWithdrawals`).
 * @returns The band's state.
 */
export function strategyRecordState(
  availability: EarnVaultDepositAvailability,
  holdings: StrategyRecordHoldings,
  withdrawals: readonly EarnMovement[]
): StrategyRecordState {
  const [newest] = withdrawals;
  if (newest !== undefined) {
    // One its provider prices as it pays still names what it asked for in a token.
    const amounts = withdrawals.map(
      (withdrawal) => pendingExitAmount(withdrawal) ?? movementTokenAmount(withdrawal)
    );
    const totals = amounts.every((amount) => amount != null) ? amountsByMint(amounts) : undefined;
    return {
      kind: "withdrawing",
      count: withdrawals.length,
      word: earnMovementStatus(newest).word,
      amount: totals?.length === 1 ? totals[0] : undefined,
    };
  }
  if (holdings.kind === "held") return { kind: "active" };
  if (availability === "available") return { kind: "open" };
  return { kind: "closed", availability };
}

/** The latest transaction the project signed in the strategy, for Details' Last transaction. */
export interface StrategyRecordTransaction {
  readonly signature: string;
  readonly at: string;
}

/**
 * The newest movement with a signature in the strategy from a custody wallet: a deposit into it,
 * or a withdrawal out of a position it holds. The feed lists newest first, but a history page a
 * reader loaded can sit anywhere in it, so the newest is picked by date.
 *
 * @param operations - The shared feed, with any history read beside it.
 * @param strategy - The record's strategy.
 * @param positionIds - Every custody position the read holds in it.
 * @returns The movement's signature and when it was asked, undefined when none has one.
 */
export function strategyRecordLastTransaction(
  operations: readonly Operation[] | undefined,
  strategy: Pick<HoldingsStrategy, "id">,
  positionIds: ReadonlySet<string>
): StrategyRecordTransaction | undefined {
  let latest: StrategyRecordTransaction | undefined;
  for (const operation of operations ?? []) {
    const signature = operation.result?.signature;
    if (!signature) continue;
    const { intent } = operation;
    const ours =
      intent.kind === "earn.deposit"
        ? intent.strategyId === strategy.id && "walletId" in intent.source
        : earnWithdrawalPositionIds(operation).some((id) => positionIds.has(id));
    if (!ours) continue;
    if (latest === undefined || Date.parse(operation.createdAt) > Date.parse(latest.at)) {
      latest = { signature, at: operation.createdAt };
    }
  }
  return latest;
}

/** The share of the strategy's capital at work: everything but the unallocated share. */
export interface StrategyRecordDeployment {
  /** Percent units ("95.0" is 95%). */
  readonly pct: string;
  readonly rows: readonly StrategyCompositionRow[];
  readonly composition: EarnCachedVaultComposition;
}

/**
 * The deployed share from the composition snapshot: 100 less the unallocated share, exactly.
 * Not published while discovery attached no snapshot or one naming no capital.
 *
 * @param strategy - The record's strategy.
 * @returns The share deployed and the holdings behind it.
 */
export function strategyRecordDeployment(
  strategy: Pick<HoldingsStrategy, "composition">
): RecordFigure<StrategyRecordDeployment> {
  const composition = strategy.composition;
  if (composition === undefined) return UNPUBLISHED;
  const rows = strategyCompositionRows(composition);
  if (rows.length === 0) return UNPUBLISHED;
  const unallocated = composition.unallocated.pct;
  const scale = decimalScale(unallocated);
  let units: bigint;
  try {
    units = parseDecimalAmount("100", scale) - parseDecimalAmount(unallocated, scale);
  } catch {
    return UNREAD;
  }
  if (units < 0n) return UNREAD;
  return figure({ pct: formatDecimalAmount(units, scale), rows, composition });
}

/** The catalogue facts Details lists, each stated or named missing. */
export interface StrategyRecordFacts {
  /** The provider's curator id, as discovery reports it. */
  readonly curator: RecordFigure<string>;
  /** The provider's reported deposits, in dollars. */
  readonly totalDeposits: RecordFigure<string>;
  readonly deployed: RecordFigure<StrategyRecordDeployment>;
  readonly shareMint: RecordFigure<string>;
  /** The provider-reported APY as a decimal rate, with when it was observed. */
  readonly apy: RecordFigure<{ readonly value: string; readonly observedAt: string | null }>;
}

/**
 * The facts the strategy's catalogue row and composition snapshot state, each named missing
 * rather than invented: a provider that publishes no curator, deposits figure, snapshot or share
 * token reads Not published.
 *
 * @param strategy - The record's strategy.
 * @returns Its facts.
 */
export function strategyRecordFacts(strategy: HoldingsStrategy): StrategyRecordFacts {
  const curator = strategy.riskMetadata?.curator;
  const tvl = strategyTvlUsd(strategy);
  const rate = earnStrategyRateValue(strategy);
  return {
    curator: typeof curator === "string" && curator.trim() ? figure(curator.trim()) : UNPUBLISHED,
    totalDeposits: tvl === undefined ? UNPUBLISHED : figure(tvl),
    deployed: strategyRecordDeployment(strategy),
    shareMint: strategy.shareMint ? figure(strategy.shareMint) : UNPUBLISHED,
    apy:
      rate === undefined
        ? UNPUBLISHED
        : figure({ value: rate, observedAt: strategy.rate?.observedAt ?? null }),
  };
}
