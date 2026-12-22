import type { EarnVaultPositionIntermediate } from "@sdp/types/earn";
import { sumDecimalStrings } from "./earn-decimal";
import type { EarnPendingExit } from "./earn-pending-exit";

/**
 * A position's whole deposit-token value: its shares, any par intermediate it still holds
 * (Hastra wYLDS after a cancelled par request), and what its withdrawals have pending with their
 * provider, which is the holder's until it is paid. Undefined whenever the shares' own value is,
 * or a figure is malformed.
 */
export function earnVaultHoldingValue(position: {
  tokenValue?: string;
  parIntermediate?: Pick<EarnVaultPositionIntermediate, "tokenValue">;
  pendingExit?: EarnPendingExit | null;
}): string | undefined {
  if (position.tokenValue === undefined) return undefined;
  const others = [position.parIntermediate?.tokenValue, position.pendingExit?.tokenValue];
  const amounts = others.filter((amount) => amount !== undefined);
  return amounts.length === 0
    ? position.tokenValue
    : sumDecimalStrings([position.tokenValue, ...amounts]);
}

/** Quantity held when an intermediate redemption route is selected. */
export type EarnVaultParRedemptionSource = "shares" | "intermediate";
