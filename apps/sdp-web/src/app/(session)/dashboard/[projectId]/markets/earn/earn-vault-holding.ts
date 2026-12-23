import type { EarnVaultPositionIntermediate } from "@sdp/types/earn";
import { sumDecimalStrings } from "./earn-decimal";
import type { EarnPendingExit } from "./earn-pending-exit";

/** A single deposit token, or dollars across different USD stablecoins. */
export type EarnHoldingUnit = { readonly mint: string } | "USD";

/** What a read says one position is worth, in its deposit token. */
interface EarnVaultHolding {
  tokenValue?: string;
  parIntermediate?: Pick<EarnVaultPositionIntermediate, "tokenValue">;
  pendingExit?: EarnPendingExit | null;
}

/**
 * What a position's wallet holds: its shares, and any par intermediate it still has (Hastra wYLDS
 * after a cancelled par request). Undefined whenever the shares' own value is, or a figure is
 * malformed, so it also tells a balance no one could read.
 */
export function earnVaultWalletValue({
  parIntermediate,
  tokenValue,
}: EarnVaultHolding): string | undefined {
  return tokenValue === undefined || parIntermediate === undefined
    ? tokenValue
    : sumDecimalStrings([tokenValue, parIntermediate.tokenValue]);
}

/**
 * A position's whole value: what its wallet holds, and what its withdrawals have pending with
 * their provider, which is the holder's until it is paid. Undefined while either is unknown, so a
 * total never leaves money out without saying so.
 */
export function earnVaultHoldingValue(position: EarnVaultHolding): string | undefined {
  const held = earnVaultWalletValue(position);
  if (held === undefined || position.pendingExit == null) return held;
  const pending = position.pendingExit.tokenValue;
  return pending === undefined ? undefined : sumDecimalStrings([held, pending]);
}

/** What several positions are worth together, or why no total can be stated. */
export type EarnVaultTotal =
  | { readonly kind: "known"; readonly value: string }
  /** A balance was not read. */
  | { readonly kind: "unread" }
  /** Every balance was read, and a withdrawal's amount is known only once its provider pays. */
  | { readonly kind: "awaitsPayout" };

/**
 * The total every summary and row states for the positions it counts (`earnVaultHoldingValue`).
 *
 * @param positions - The positions to total.
 * @returns Their value, or why it can't be stated.
 */
export function totalEarnVaultHoldings(positions: readonly EarnVaultHolding[]): EarnVaultTotal {
  if (positions.some((position) => earnVaultWalletValue(position) === undefined))
    return { kind: "unread" };
  const values = positions.map(earnVaultHoldingValue);
  if (!values.every((value) => value !== undefined)) return { kind: "awaitsPayout" };
  // Holding nothing is a real zero.
  const value = values.length === 0 ? "0" : sumDecimalStrings(values);
  return value === undefined ? { kind: "unread" } : { kind: "known", value };
}

/** Quantity held when an intermediate redemption route is selected. */
export type EarnVaultParRedemptionSource = "shares" | "intermediate";
