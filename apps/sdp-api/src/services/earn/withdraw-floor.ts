import {
  type EarnSlippageFloor,
  earnWithdrawBalanceFloor,
  earnWithdrawSlippageFloor,
} from "@sdp/types/provider-access";
import { isEarnWithdrawBalanceFloorEnabled } from "@/lib/feature-flags";
import type { Env } from "@/types/env";

/**
 * A direct exit's payout floor: the tolerance its minimum is derived from, and what enforces
 * that minimum on chain. `program` means the provider's withdraw instruction takes it;
 * `balance_check` means SDP appends a Lighthouse check on the owner's deposit-token account.
 */
export interface EarnWithdrawFloor {
  tolerance: EarnSlippageFloor;
  enforcedBy: "program" | "balance_check";
}

/** The provider's withdrawal floor in this deployment, or null when nothing can enforce one. */
export function earnWithdrawFloor(
  env: Pick<Env, "EARN_WITHDRAW_BALANCE_FLOOR_ENABLED">,
  provider: string
): EarnWithdrawFloor | null {
  const program = earnWithdrawSlippageFloor(provider);
  if (program !== null) return { tolerance: program, enforcedBy: "program" };
  const balance = earnWithdrawBalanceFloor(provider);
  return balance !== null && isEarnWithdrawBalanceFloorEnabled(env)
    ? { tolerance: balance, enforcedBy: "balance_check" }
    : null;
}
