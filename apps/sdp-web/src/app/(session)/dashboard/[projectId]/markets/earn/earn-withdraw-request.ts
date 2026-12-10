import { decimalScale, formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnWithdrawalExitRouteId } from "@sdp/types/earn-withdrawal-routes";
import type { Operation, OperationIntent } from "@sdp/types/operations";
import { compareUnsignedDecimals, isPositiveDecimal, sumDecimalStrings } from "./earn-decimal";
import { isEarnMovementInFlight, movementTokenAmount } from "./earn-movement-status";
import { earnWithdrawalPositionIds } from "./earn-withdrawal-recovery";

/**
 * A withdrawal's request: what it can take from one position, worked out with exact decimals from
 * the live position read, and the intent and retry fingerprint it is sent under. No "use client"
 * directive: nothing here renders.
 */

/** The tolerance a withdrawal opens on, in basis points: 0.5%. */
export const DEFAULT_WITHDRAWAL_SLIPPAGE_BPS = 50;

/** Where a withdrawal takes from: the position's shares, or the par intermediate it holds. */
export type EarnWithdrawSource = "shares" | "intermediate";

/**
 * What a withdrawal's amount is counted in, and how much of it is free to take now.
 *
 * - `token`: the position's token, while its value reads.
 * - `shares`: its shares, when the value didn't read, so no token amount converts.
 * - `intermediate`: the par intermediate a Redeem takes.
 */
export interface EarnWithdrawLimit {
  readonly unit: "token" | "shares" | "intermediate";
  /** The mint the amount is in; undefined for shares. */
  readonly mint: string | undefined;
  /** Free to withdraw now, in the unit; undefined when the read didn't say. */
  readonly free: string | undefined;
  /**
   * Every share is free, so Max asks for the whole position (`kind: "all"`), which SDP reads live
   * and which leaves no dust behind the token value moving between the read and the quote.
   */
  readonly freeIsAll: boolean;
  /** The shares free now (`withdrawableShares`), which Max asks for while some are locked. */
  readonly freeShares: string | undefined;
}

/**
 * What Max asks SDP for, beside the amount it shows: the whole position while every share is
 * free, else exactly the free shares. A token amount would come back to shares at SDP's own price
 * and land under or over what is free, never on it.
 */
export type EarnWithdrawMax = "all" | { readonly shares: string };

/**
 * Max for a limit: the amount the field shows, and what is sent for it.
 *
 * @param limit - What the position can give (`earnWithdrawLimit`).
 * @returns The amount and request, or undefined while what is free didn't read.
 */
export function earnWithdrawMax(
  limit: EarnWithdrawLimit
): { amount: string; max: EarnWithdrawMax | undefined } | undefined {
  if (limit.free === undefined || !isPositiveDecimal(limit.free)) return undefined;
  // A Redeem's amount is the intermediate itself, and a shares amount is the free shares, so the
  // amount shown is what is sent; only the whole position asks for more than that.
  if (limit.unit !== "token")
    return { amount: limit.free, max: limit.freeIsAll ? "all" : undefined };
  if (limit.freeIsAll) return { amount: limit.free, max: "all" };
  return limit.freeShares === undefined
    ? undefined
    : { amount: limit.free, max: { shares: limit.freeShares } };
}

/**
 * The token value of the free shares, floored at the value's own scale: what is withdrawable now
 * (`withdrawableShares`) as a share of every share held. Undefined when a figure didn't read or
 * isn't a decimal.
 */
function freeTokenValue(tokenValue: string, shares: string, withdrawable: string) {
  try {
    const scale = decimalScale(tokenValue);
    const shareScale = Math.max(decimalScale(shares), decimalScale(withdrawable));
    const held = parseDecimalAmount(shares, shareScale);
    if (held === 0n) return formatDecimalAmount(0n, scale);
    // Non-negative bigints divide toward zero, so the result is floored: never more than free.
    const value =
      (parseDecimalAmount(tokenValue, scale) * parseDecimalAmount(withdrawable, shareScale)) / held;
    return formatDecimalAmount(value, scale);
  } catch {
    return undefined;
  }
}

/**
 * What a withdrawal from a position can take: in its token while the position's value reads,
 * else in shares, and only what is withdrawable now, never the locked shares too.
 *
 * @param position - The live position read.
 * @param source - Whether the withdrawal takes shares or redeems the par intermediate.
 * @returns The unit, its mint, what is free and whether that is everything.
 */
export function earnWithdrawLimit(
  position: Pick<
    EarnVaultPosition,
    "parIntermediate" | "shares" | "tokenMint" | "tokenValue" | "withdrawableShares"
  >,
  source: EarnWithdrawSource
): EarnWithdrawLimit {
  if (source === "intermediate") {
    const intermediate = position.parIntermediate;
    return {
      unit: "intermediate",
      mint: intermediate?.mint,
      free: intermediate?.withdrawableAmount,
      freeIsAll: false,
      freeShares: undefined,
    };
  }
  const { shares, tokenValue, withdrawableShares } = position;
  const allFree =
    shares !== undefined &&
    withdrawableShares !== undefined &&
    (compareUnsignedDecimals(withdrawableShares, shares) ?? -1) >= 0;
  if (tokenValue === undefined) {
    return {
      unit: "shares",
      mint: undefined,
      free: withdrawableShares,
      freeIsAll: allFree,
      freeShares: withdrawableShares,
    };
  }
  let free: string | undefined;
  if (allFree) free = tokenValue;
  else if (shares !== undefined && withdrawableShares !== undefined) {
    free = freeTokenValue(tokenValue, shares, withdrawableShares);
  }
  return {
    unit: "token",
    mint: position.tokenMint,
    free,
    freeIsAll: allFree,
    freeShares: withdrawableShares,
  };
}

/**
 * Whether an amount asks for more than is free. An amount or a free figure that doesn't read
 * blocks nothing, since SDP checks what it builds.
 *
 * @param amount - The amount typed.
 * @param free - What is free in the same unit (`EarnWithdrawLimit.free`).
 * @returns True only when both read and the amount is larger.
 */
export function exceedsFree(amount: string, free: string | undefined): boolean {
  if (free === undefined || !isPositiveDecimal(amount)) return false;
  return compareUnsignedDecimals(amount, free) === 1;
}

/**
 * The withdrawals from a position still on their way out, added up in one mint: what "is already
 * on its way out" names. Undefined when none is, and when any of them names no amount in that
 * mint, so the sum is never a part of what is moving.
 *
 * @param operations - The shared operations feed.
 * @param positionId - The position withdrawn from.
 * @param mint - The mint the sum is in, the withdrawal's own unit.
 * @returns The sum, or undefined.
 */
export function earnPositionOutgoing(
  operations: readonly Operation[] | undefined,
  positionId: string,
  mint: string | undefined
): string | undefined {
  if (mint === undefined) return undefined;
  const values: string[] = [];
  for (const operation of operations ?? []) {
    if (operation.kind !== "earn.withdraw" || !isEarnMovementInFlight(operation)) continue;
    if (!earnWithdrawalPositionIds(operation).includes(positionId)) continue;
    const amount = movementTokenAmount(operation);
    if (amount === undefined || amount.mint !== mint) return undefined;
    values.push(amount.value);
  }
  return values.length === 0 ? undefined : sumDecimalStrings(values);
}

/** A withdrawal as entered, before it is sent. */
export interface EarnWithdrawRequestInput {
  readonly source: EarnWithdrawSource;
  /** The amount typed, in the limit's unit (`EarnWithdrawLimit.unit`). */
  readonly amount: string;
  /** What Max asked for (`earnWithdrawMax`); any edit to the amount clears it. */
  readonly max: EarnWithdrawMax | undefined;
  readonly unit: EarnWithdrawLimit["unit"];
  readonly slippageBps: number;
  /** The exit taken after the one SDP tried was refused; SDP picks the route otherwise. */
  readonly route: EarnWithdrawalExitRouteId | undefined;
}

type WithdrawIntent = Extract<OperationIntent, { kind: "earn.withdraw" }>;

function withdrawalAmount(
  position: Pick<EarnVaultPosition, "parIntermediate" | "tokenMint">,
  input: EarnWithdrawRequestInput
): WithdrawIntent["amount"] {
  if (input.source === "intermediate") {
    const intermediate = position.parIntermediate;
    if (intermediate === undefined) throw new Error("This position holds nothing to redeem.");
    return { kind: "intermediate", mint: intermediate.mint, value: input.amount };
  }
  if (input.max === "all") return { kind: "all" };
  if (input.max !== undefined) return { kind: "shares", value: input.max.shares };
  return input.unit === "shares"
    ? { kind: "shares", value: input.amount }
    : { kind: "token", mint: position.tokenMint, value: input.amount };
}

/**
 * The withdrawal SDP is asked to prepare, and the fingerprint its retry key is claimed under:
 * every input that shapes the request, so a retry of the same request reuses its key and any
 * change claims a new one.
 *
 * @param projectId - The project the request runs in.
 * @param position - The position withdrawn from.
 * @param input - The withdrawal as entered.
 * @returns The intent and its fingerprint.
 */
export function earnWithdrawalRequest(
  projectId: string | undefined,
  position: Pick<EarnVaultPosition, "custodyWalletId" | "id" | "parIntermediate" | "tokenMint">,
  input: EarnWithdrawRequestInput
): { intent: WithdrawIntent; fingerprint: string } {
  const intent: WithdrawIntent = {
    kind: "earn.withdraw",
    positionId: position.id,
    amount: withdrawalAmount(position, input),
    slippageBps: input.slippageBps,
  };
  if (input.route !== undefined) intent.route = input.route;
  const intermediate = input.source === "intermediate";
  const { max } = input;
  // Max's free shares claim the key a typed shares amount of the same value would: one request.
  const shares = max !== undefined && max !== "all" ? max.shares : undefined;
  const fingerprint = JSON.stringify([
    projectId,
    "prepare",
    "withdraw",
    position.id,
    position.custodyWalletId,
    intermediate ? position.parIntermediate?.mint : position.tokenMint,
    intermediate,
    max === "all" ? null : (shares ?? input.amount),
    max === "all",
    shares !== undefined || input.unit === "shares" ? "shares" : "token",
    // The tolerance sent, never how it was entered: the 0.5% preset and a custom "0.5" are one
    // request and claim one key.
    String(input.slippageBps),
    input.route ?? null,
  ]);
  return { intent, fingerprint };
}

/**
 * The withdrawal that returns a position's set-aside shares: All, which is the only amount SDP
 * offers a recovery for. SDP answers with the recovery beside any exit still open
 * (`select_option`), and nothing moves until one is picked.
 *
 * @param projectId - The project the request runs in.
 * @param position - The position the shares return to.
 * @param route - An exit taken after SDP refused the one it tried.
 * @returns The intent and its fingerprint.
 */
export function earnWithdrawalRecoveryRequest(
  projectId: string | undefined,
  position: Pick<EarnVaultPosition, "custodyWalletId" | "id" | "parIntermediate" | "tokenMint">,
  route?: EarnWithdrawalExitRouteId
) {
  return earnWithdrawalRequest(projectId, position, {
    source: "shares",
    amount: "",
    max: "all",
    unit: "token",
    slippageBps: DEFAULT_WITHDRAWAL_SLIPPAGE_BPS,
    route,
  });
}
