import { isEarnProviderId } from "@sdp/earn";
import { providerNotConfigured } from "@sdp/earn/errors";
import { isClusterFundableInEnvironment } from "@sdp/earn/support";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  type EarnProviderId,
  earnDepositStyle,
  isVaultDirectDepositEnabled,
} from "@sdp/types/provider-access";
import { getDb } from "@/db/client";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { badRequest, forbidden } from "@/lib/errors";
import type { AppContext } from "@/routes/earn/context";
import { earnShelfAdmission } from "@/routes/earn/strategy-catalogue";
import {
  assertEarnJurisdictionAdmits,
  type EarnJurisdictionCredential,
  earnJurisdictionCredentialOf,
} from "@/services/earn/jurisdiction-gate";
import {
  assertProjectProviderAdmitted,
  assertProviderAvailable,
} from "@/services/provider-availability.service";
import type { Env } from "@/types/env";

/**
 * New deposits open only into strategies meeting the mainnet TVL floor
 * and listed on the Earn shelf
 * (`@sdp/types/earn-shelf`). Both admission entry points below run this first,
 * so preparation, submission and the operation worker refuse the same way, and
 * a strategy taken off the shelf after preparation refuses at submit too.
 *
 * The public `reason` stays `catalogue_only`; `catalogueReason` says which
 * rule refused — `off_shelf`, `missing_tvl`, `stale_tvl` or `low_tvl` — the way the
 * jurisdiction gate reports `jurisdictionReason` next to `region_unavailable`.
 * A maintainer deciding whether to edit `EARN_SHELF` reads this detail before
 * touching the list: a vault below the TVL floor stays catalogue-only even
 * once listed.
 */
function assertStrategyOnShelf(strategy: EarnStrategyRow): void {
  const admission = earnShelfAdmission(strategy);
  if (admission !== "listed") {
    throw badRequest("This strategy is available for discovery only", {
      reason: "catalogue_only",
      catalogueReason: admission,
      strategyId: strategy.id,
    });
  }
}

/** Shared admission for catalogue status, cluster and provider deposit capability. */
export function assertStrategyDepositable(
  strategy: EarnStrategyRow,
  environment: SdpEnvironment
): void {
  if (strategy.environment !== environment) {
    // Phrased as "not found" upstream; reaching here means a caller crossed
    // project environments with a valid id from the other one.
    throw badRequest(`Strategy ${strategy.id} does not belong to this ${environment} project.`);
  }

  if (strategy.status !== "active") {
    throw badRequest(
      `Strategy ${strategy.id} is ${strategy.status} and cannot accept new deposits. ` +
        "An operator pauses a strategy to stop money going in — existing positions are unaffected.",
      { strategyId: strategy.id, status: strategy.status }
    );
  }

  // The single fundability rule. Do NOT re-derive the cluster comparison here
  // or anywhere else (@sdp/earn support.ts): a second copy is a second thing
  // that can drift toward permissive.
  if (!isClusterFundableInEnvironment(strategy.host_cluster, environment)) {
    throw badRequest(
      `This strategy lives on ${strategy.host_cluster}, which is not fundable from a ${environment} project.`,
      { strategyId: strategy.id, hostCluster: strategy.host_cluster, environment }
    );
  }
}

/**
 * Re-admit a recorded strategy before starting asynchronous custody approval.
 * `credential` is who acts on it now: the submitting caller, or the worker's
 * recorded attempt principal.
 */
export async function assertRecordedStrategyDepositAdmitted(
  env: Env,
  scope: { organizationId: string; projectId: string },
  strategy: EarnStrategyRow,
  credential: EarnJurisdictionCredential
): Promise<void> {
  const { environment } = currentClusterScope();
  assertStrategyOnShelf(strategy);
  assertVaultDirectDepositStyle(strategy.provider);
  if (!isEarnProviderId(strategy.provider))
    throw providerNotConfigured("Strategy provider is unavailable");
  assertVaultDepositEnvironmentOpen(environment, strategy.provider);
  await assertProjectProviderAdmitted(env, getDb(env), scope, {
    family: "earn",
    provider: strategy.provider,
  });
  assertStrategyDepositable(strategy, environment);
  await assertEarnJurisdictionAdmits(
    getDb(env),
    scope,
    { ...strategy, provider: strategy.provider },
    credential
  );
}

/**
 * Whether `provider` takes NEW vault deposits from a project in `environment`:
 * the environment's cluster must carry one of the provider's deployments
 * (`EARN_PROVIDER_DEPLOYED_CLUSTERS` in @sdp/types). A mainnet vault is
 * therefore depositable from a production project only, whichever provider
 * fronts it. The dashboard reads the same predicate, so it never advertises
 * an action this refuses. Exits never call this (ADR 0002).
 */
function assertVaultDepositEnvironmentOpen(
  environment: SdpEnvironment,
  provider: EarnProviderId
): void {
  if (!isVaultDirectDepositEnabled(environment, provider)) {
    throw forbidden(
      `Vault deposits for ${provider} are not available from a ${environment} project.`
    );
  }
}

/**
 * The vault-deposit shape: a custodial provider reaching a vault route would
 * silently skip its wallet-provisioning model. It depends on the provider
 * alone, so the custody deposit checks it before its replay lookup.
 */
export function assertVaultDirectDepositStyle(provider: string): void {
  if (earnDepositStyle(provider) !== "vault_direct") {
    throw badRequest(`${provider} does not support strategy deposits.`);
  }
}

/**
 * Shared money-in admission for strategy preparation and execution adapters.
 * Runs in order: the Earn shelf, deposit-style shape, provider registration, environment capability,
 * the project provider rule, catalogue admission and the organization's
 * jurisdiction. The builder checks the exposure cap once it knows the
 * amount in the vault's deposit token. Withdrawal handlers must never call
 * either deposit check (ADR 0002).
 *
 * Strategy RESOLUTION stays with the caller on purpose: the deposit route
 * resolves bare-by-id (browse policy never gates money).
 */
export async function assertVaultDepositAdmissible(
  c: AppContext,
  strategy: EarnStrategyRow
): Promise<EarnProviderId> {
  const { environment } = currentClusterScope();

  assertStrategyOnShelf(strategy);
  assertVaultDirectDepositStyle(strategy.provider);
  if (!isEarnProviderId(strategy.provider)) {
    throw providerNotConfigured(
      `Earn provider ${strategy.provider} is not available in this deployment`
    );
  }
  const provider = strategy.provider;

  assertVaultDepositEnvironmentOpen(environment, provider);
  await assertProviderAvailable(c, { family: "earn", provider });
  assertStrategyDepositable(strategy, environment);
  const auth = getAuth(c);
  await assertEarnJurisdictionAdmits(
    getDb(c.env),
    { organizationId: auth.organizationId, projectId: requireProjectId(c) },
    { ...strategy, provider },
    earnJurisdictionCredentialOf(auth)
  );

  return provider;
}
