import type { SdpEnvironment } from "@sdp/types/api-keys";
import { internalError } from "@/lib/errors";
import type { Env } from "@/types/env";
import { resolveVaultParRedemptionClient } from "./execution-registry";
import { earnRuntime } from "./runtime";
import type { PreparedStrategySigningTarget } from "./strategy-transactions.service";
import { createVaultDeadline } from "./vault-deadline";
import { currentRedemptionCycle } from "./vault-queued-withdrawal-reconciliation.service";

/** Verify consent again before a new signing request or SDP broadcast. */
export async function matchesReviewedRedemption(
  env: Env,
  environment: SdpEnvironment,
  built: Pick<PreparedStrategySigningTarget, "provider" | "owner_address" | "vault_address">,
  release: NonNullable<PreparedStrategySigningTarget["release"]>
) {
  if (
    !release.release_creation_signature ||
    !release.release_created_at ||
    !release.release_amount ||
    release.share_decimals === null ||
    release.asset_decimals === null
  )
    return false;
  const client = resolveVaultParRedemptionClient(env, built.provider, createVaultDeadline());
  if (!client) throw internalError("Missing redemption provider for release admission");
  const live = await client.readParRedemptionRequest(earnRuntime(env), {
    providerReference: built.vault_address,
    requestAddress: release.request_address,
  });
  const request = live.request;
  if (
    !request ||
    live.requestAddress !== release.request_address ||
    request.requestAddress !== release.request_address ||
    request.providerReference !== built.vault_address ||
    request.owner !== built.owner_address ||
    request.intermediateMint !== release.intermediate_mint ||
    request.intermediateAmount !== release.release_amount
  )
    return false;
  const cycle = await currentRedemptionCycle(
    env,
    client,
    {
      environment,
      vault_address: built.vault_address,
      request_address: release.request_address,
      share_decimals: release.share_decimals,
      asset_decimals: release.asset_decimals,
    },
    built.owner_address,
    request.intermediateAmount
  );
  return (
    cycle !== null &&
    cycle.signature === release.release_creation_signature &&
    cycle.createdAt === release.release_created_at &&
    cycle.mint === release.intermediate_mint
  );
}
