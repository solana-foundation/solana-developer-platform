import { prorateDecimalAmount } from "@sdp/payments/decimal";
import { type EarnStrategy, type EarnVaultPosition, earnSwapSourceTokens } from "@sdp/types/earn";
import type { EarnWithdrawalExitRouteId } from "@sdp/types/earn-withdrawal-routes";
import type { Operation, OperationIntent } from "@sdp/types/operations";
import { earnWithdrawSlippageFloor } from "@sdp/types/provider-access";
import { type SolanaCluster, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { compareUnsignedDecimals, isPositiveDecimal, sumDecimalStrings } from "./earn-decimal";
import { isEarnMovementInFlight, movementTokenAmount } from "./earn-movement-status";
import { isWithdrawalPosition } from "./earn-withdrawal-recovery";

/**
 * A withdrawal's request: what it can take from one position, worked out with exact decimals from
 * the live position read, and the intent and retry fingerprint it is sent under. No "use client"
 * directive: nothing here renders.
 */

/**
 * The tolerance a withdrawal opens with, or undefined for none, which hides the control. Only
 * off-shelf positions lack discovery's answer. A null policy means the exit can't enforce a
 * floor; a null default means it can but applies none, so a vault exit never fails because its
 * rate fell between preparation and signing.
 */
export function defaultWithdrawalSlippageBps(
  provider: string,
  policy: EarnStrategy["withdrawalSlippage"] | undefined
): number | undefined {
  const resolved = policy === undefined ? earnWithdrawSlippageFloor(provider) : policy;
  return resolved?.defaultToleranceBps ?? undefined;
}

/** Where a withdrawal takes from: the position's shares, or the par intermediate it holds. */
export type EarnWithdrawSource = "shares" | "intermediate";

/**
 * What a withdrawal's amount is counted in.
 *
 * - `token`: the position's token, while its value reads.
 * - `shares`: its shares, when the value didn't read, so no token amount converts.
 * - `intermediate`: the par intermediate a Redeem takes.
 */
export const earnWithdrawUnitSchema = z.enum(["token", "shares", "intermediate"]);

export type EarnWithdrawUnit = z.infer<typeof earnWithdrawUnitSchema>;

/** What a withdrawal's amount is counted in (`EarnWithdrawUnit`), and how much is free now. */
export interface EarnWithdrawLimit {
  readonly unit: EarnWithdrawUnit;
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
export const earnWithdrawMaxSchema = z.object({
  kind: z.enum(["all", "shares"]),
  /** Remember the selected quantity even when the intent sends only "all". */
  shares: z.string(),
});

export type EarnWithdrawMax = z.infer<typeof earnWithdrawMaxSchema>;

// Recovery asks for the whole position even when no shares are currently free.
const MAX_ALL = { kind: "all" } as const;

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
  // A Redeem asks for the displayed intermediate amount directly.
  if (limit.unit === "intermediate") return { amount: limit.free, max: undefined };
  if (limit.freeShares === undefined) return undefined;
  return {
    amount: limit.free,
    max: { kind: limit.freeIsAll ? "all" : "shares", shares: limit.freeShares },
  };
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
    // A whole-token value can still leave a fraction of a token unlocked.
    free = prorateDecimalAmount(
      tokenValue,
      withdrawableShares,
      shares,
      WELL_KNOWN_TOKEN_BY_MINT.get(position.tokenMint)?.decimals
    );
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
 * A limit in the unit an amount was entered in. While the section holds a request made from that
 * amount, a read that counts the position in another unit (its value stopped or started reading)
 * leaves the field counting as entered, so it shows what Submit sends. What is free in that unit
 * is then unknown, so Max is not offered and nothing is blocked on it.
 *
 * @param limit - The live read's limit (`earnWithdrawLimit`).
 * @param unit - The unit the amount was entered in.
 * @param tokenMint - The position's token, which a token amount counts in.
 * @returns The live limit when the units agree, else the entered unit with nothing known free.
 */
export function earnWithdrawLimitIn(
  limit: EarnWithdrawLimit,
  unit: EarnWithdrawUnit,
  tokenMint: string
): EarnWithdrawLimit {
  if (unit === limit.unit) return limit;
  return {
    unit,
    mint: unit === "token" ? tokenMint : undefined,
    free: undefined,
    freeIsAll: false,
    freeShares: undefined,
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
    if (!isWithdrawalPosition(operation, positionId)) continue;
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
  readonly max: EarnWithdrawMax | typeof MAX_ALL | undefined;
  readonly unit: EarnWithdrawUnit;
  readonly slippageBps: number | undefined;
  /** The exit taken after the one SDP tried was refused; SDP picks the route otherwise. */
  readonly route: EarnWithdrawalExitRouteId | undefined;
  /**
   * The stablecoin to receive, when it is not the position's token: SDP swaps the proceeds in
   * the same transaction. Undefined, or the position's token, pays in the position's token.
   */
  readonly payoutMint?: string;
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
  if (input.max?.kind === "all") return { kind: "all" };
  if (input.max?.kind === "shares") return { kind: "shares", value: input.max.shares };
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
  };
  if (input.slippageBps !== undefined) intent.slippageBps = input.slippageBps;
  if (input.route !== undefined) intent.route = input.route;
  const payoutMint =
    input.payoutMint !== undefined && input.payoutMint !== position.tokenMint
      ? input.payoutMint
      : undefined;
  if (payoutMint !== undefined) intent.payoutMint = payoutMint;
  const intermediate = input.source === "intermediate";
  const all = input.max?.kind === "all";
  // Max's free shares claim the key a typed shares amount of the same value would: one request.
  const shares = input.max?.kind === "shares" ? input.max.shares : undefined;
  const fingerprint = JSON.stringify([
    projectId,
    "prepare",
    "withdraw",
    position.id,
    position.custodyWalletId,
    intermediate ? position.parIntermediate?.mint : position.tokenMint,
    intermediate,
    all ? null : (shares ?? input.amount),
    all,
    shares !== undefined || input.unit === "shares" ? "shares" : "token",
    // The tolerance sent, never how it was entered: the 0.5% preset and a custom "0.5" are one
    // request and claim one key.
    input.slippageBps === undefined ? null : String(input.slippageBps),
    input.route ?? null,
    // Only a payout swap adds a field, so every other request keeps the key it claimed before.
    ...(payoutMint === undefined ? [] : [payoutMint]),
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
 * @param policy - The same default as Max for any instant exit offered beside recovery.
 * @returns The intent and its fingerprint.
 */
export function earnWithdrawalRecoveryRequest(
  projectId: string | undefined,
  position: Pick<
    EarnVaultPosition,
    "custodyWalletId" | "id" | "parIntermediate" | "provider" | "tokenMint"
  >,
  route?: EarnWithdrawalExitRouteId,
  policy?: EarnStrategy["withdrawalSlippage"]
) {
  return earnWithdrawalRequest(projectId, position, {
    source: "shares",
    amount: "",
    max: MAX_ALL,
    unit: "token",
    slippageBps: defaultWithdrawalSlippageBps(position.provider, policy),
    route,
  });
}

/**
 * The stablecoins a withdrawal can pay out in: the position's token first, then the other
 * stablecoins a deposit can swap from on the strategy's cluster. One entry (the token alone)
 * means no choice: a cluster without swaps, or a token Jupiter swaps aren't approved for.
 */
export function earnPayoutMints(
  cluster: SolanaCluster | undefined,
  tokenMint: string
): readonly string[] {
  if (cluster === undefined) return [tokenMint];
  const swappable = earnSwapSourceTokens(cluster).map(({ mint }) => mint);
  if (!swappable.includes(tokenMint)) return [tokenMint];
  return [tokenMint, ...swappable.filter((mint) => mint !== tokenMint)];
}

/**
 * The stablecoin a withdrawal sends as its payout: the one a held request names, so the field
 * shows what Submit sends; else the member's choice; else SDP's suggestion when it is offered;
 * else the position's token. Without a choice to make it is always the position's token.
 */
export function earnPayoutMint(input: {
  mints: readonly string[];
  tokenMint: string;
  held: string | undefined;
  chosen: string | undefined;
  suggested: string | undefined;
}): string {
  const { mints, tokenMint, held, chosen, suggested } = input;
  if (mints.length <= 1) return tokenMint;
  if (held !== undefined) return held;
  if (chosen !== undefined) return chosen;
  return suggested !== undefined && mints.includes(suggested) ? suggested : tokenMint;
}
