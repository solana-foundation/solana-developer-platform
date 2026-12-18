import { supportsVaultDirect } from "@sdp/earn/capabilities";
import type { EarnSwapLeg, EarnVaultProvider, EarnVaultTransactionPlan } from "@sdp/earn/types";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { SdpTransactionVersion } from "@sdp/solana/transaction-message";
import { EARN_SWAP_DEFAULT_SLIPPAGE_BPS } from "@sdp/types/earn";
import {
  EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS,
  earnDepositSwapMints,
  isEarnDepositSwapRefusal,
} from "@sdp/types/earn-deposit-eligibility";
import { address } from "@solana/kit";
import { AppError } from "@/lib/errors";
import { isEarnVaultSponsorshipEnabled } from "@/lib/feature-flags";
import { getLogger } from "@/runtime/logger";
import type { CustodyExecutionProfile } from "@/services/custody/execution-mode";
import { createMintLookupCache } from "@/services/mint-lookup-cache";
import type { Env } from "@/types/env";
import {
  COMPACT_SWAP_ROUTE,
  fetchJupiterSwapLeg,
  JupiterIntermediateAtaRequiredError,
  MAX_COMPUTE_UNIT_LIMIT,
  withComputeUnitLimit,
} from "./jupiter-swap.service";
import { earnRuntime } from "./runtime";
import type { VaultDeadline } from "./vault-deadline";
import { sizeVaultPlans } from "./vault-execution.service";
import { bindSwapDeposit } from "./vault-wallet.service";

// Public probe addresses model a first deposit without giving Jupiter a
// customer's wallet or balance. A sponsor adds a second required signature.
// biome-ignore lint/security/noSecrets: Public probe address.
export const EARN_SWAP_PROBE_OWNER = address("AvsA3z4Nj8hHMHhS4GzFEXh5zdvvH54Em4KVSwMDfvuF");
// biome-ignore lint/security/noSecrets: Public probe address.
const PROBE_PAYER = address("FUNQma8K2GraaQPW7om9nwdEW4NqBivRV3pr7DexdEkK");
const PROBE_AMOUNT = "100";
const routes = createMintLookupCache<boolean>(EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS);

interface DepositRouteCheck {
  client: EarnVaultProvider;
  execution: CustodyExecutionProfile;
  providerReference: string;
  depositMint: string | undefined;
  requested: readonly string[];
  deadline: VaultDeadline;
  /** The highest version the wallet's custody provider signs: preparation's v1 fallback. v0 when unset. */
  allowedVersion?: SdpTransactionVersion;
}

/**
 * Test preparation's compact fallback once per source. A valid Jupiter leg
 * alone can still overflow when the vault has a long reserve list. Only
 * eligibility is shared, never customer data, instructions, prices or outages.
 */
export async function checkDepositSwapRoutes(env: Env, check: DepositRouteCheck) {
  const { client, execution, providerReference, depositMint, requested, deadline } = check;
  const allowedVersion = check.allowedVersion ?? 0;
  if (!depositMint || !supportsVaultDirect(client)) return { swapMints: [], unavailable: [] };
  const { cluster } = currentClusterScope();
  const provider = client.provider;
  const candidates = earnDepositSwapMints(cluster, provider, depositMint).filter((mint) =>
    requested.includes(mint)
  );
  if (!env.JUPITER_SWAP_API_KEY?.trim() || candidates.length === 0) {
    return { swapMints: [], unavailable: candidates };
  }
  const sponsored =
    execution.mode === "sync" &&
    isEarnVaultSponsorshipEnabled(env, {
      cluster,
      provider,
      movement: "earn.deposit",
      swapLeg: true,
    });
  const payer = sponsored ? PROBE_PAYER : undefined;
  const allowance = execution.mode === "async" ? execution.additionalTransactionBytes : 0;
  const scope = `${cluster}:${provider}:${providerReference}:${depositMint}:${sponsored}:${allowance}:v${allowedVersion}`;
  const available = await routes.lookup(scope, candidates, async (missing) => {
    const answers = new Map<string, boolean>();
    const legs = new Map<string, EarnSwapLeg>();
    await Promise.all(
      missing.map(async (mint) => {
        try {
          const leg = await fetchJupiterSwapLeg(env, deadline, {
            inputMint: mint,
            outputMint: depositMint,
            amount: PROBE_AMOUNT,
            slippageBps: EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
            owner: EARN_SWAP_PROBE_OWNER,
            sponsored,
            payer,
            ...COMPACT_SWAP_ROUTE,
          });
          legs.set(mint, leg);
        } catch (error) {
          if (
            error instanceof JupiterIntermediateAtaRequiredError ||
            (error instanceof AppError &&
              error.code === "BAD_REQUEST" &&
              isEarnDepositSwapRefusal(error.details?.reason))
          ) {
            answers.set(mint, false);
          }
        }
      })
    );
    if (legs.size === 0) return answers;

    // Amounts and the share floor occupy fixed-width fields. One unsigned
    // sample covers every source. It is never simulated, stored or returned.
    const deposit = await client.buildVaultDeposit(earnRuntime(env), {
      providerReference,
      owner: EARN_SWAP_PROBE_OWNER,
      rentPayer: payer,
      amount: PROBE_AMOUNT,
      minSharesOut: "1",
    });
    if (deposit.assetIdentity.depositTokenMint !== depositMint) return answers;
    const plans = new Map<string, EarnVaultTransactionPlan>();
    for (const [mint, leg] of legs) {
      const bound = bindSwapDeposit(deposit, leg, "size", true);
      plans.set(mint, withComputeUnitLimit(bound, MAX_COMPUTE_UNIT_LIMIT));
    }
    const sizes = await sizeVaultPlans(
      plans,
      payer ?? EARN_SWAP_PROBE_OWNER,
      allowance,
      deadline,
      allowedVersion
    );
    for (const [mint, fits] of sizes) answers.set(mint, fits);
    return answers;
  });
  const unavailable = candidates.filter((mint) => !available.has(mint));
  if (unavailable.length) {
    getLogger().warn(
      { provider, providerReference, sponsored, unavailable },
      "Earn swap route check unavailable"
    );
  }
  return { swapMints: candidates.filter((mint) => available.get(mint)), unavailable };
}
