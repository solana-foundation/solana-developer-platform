import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import { JUPITER_LEND_EARN_PROGRAM_IDS } from "@sdp/types/jupiter-lend-programs";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { SdpJupiterLendError } from "./errors";

/** The SDK's associated token account creation program. */
// biome-ignore lint/security/noSecrets: public Solana program address
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** Top-level instructions only. Liquidity is allowed solely through Earn CPI. */
export function permittedJupiterLendPrograms(cluster: SolanaCluster): ReadonlySet<string> {
  const earn = JUPITER_LEND_EARN_PROGRAM_IDS[cluster];
  return new Set([ATA_PROGRAM, ...(earn ? [earn] : [])]);
}

export function assertJupiterLendPlanPrograms(
  plan: EarnVaultTransactionPlan
): EarnVaultTransactionPlan {
  const permitted = permittedJupiterLendPrograms(plan.cluster);
  for (const instruction of plan.instructions) {
    if (!permitted.has(instruction.programAddress)) {
      throw new SdpJupiterLendError(
        "PROGRAM_MISMATCH",
        `Jupiter Lend emitted unexpected program ${instruction.programAddress} on ${plan.cluster}`
      );
    }
  }
  return plan;
}
