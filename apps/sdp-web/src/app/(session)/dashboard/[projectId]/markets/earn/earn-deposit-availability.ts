import type { SdpEnvironment } from "@sdp/types/api-keys";
import { earnSwapSourceTokens } from "@sdp/types/earn";
import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import {
  type EarnProviderId,
  earnDepositStyle,
  earnProviderDepositSettlement,
  isVaultDirectDepositEnabled,
  type ProviderAvailabilityEntry,
} from "@sdp/types/provider-access";

export type EarnProviderAccess = Readonly<
  Partial<Record<EarnProviderId, ProviderAvailabilityEntry>>
>;

export type EarnVaultDepositAvailability =
  | "available"
  | "cluster_unavailable"
  | "strategy_unavailable"
  | "environment_unavailable"
  | "region_unavailable"
  | "access_unavailable"
  | "provider_not_configured"
  | "provider_disabled";

/** The discovery fields used to derive a strategy's funding choices. */
export type EarnDepositFundingStrategy = Pick<
  EarnStrategyWithCapabilities,
  "capabilities" | "depositMints" | "fundable" | "hostCluster" | "provider" | "status"
>;

/** Discovery controls whether the strategy offers a direct vault deposit. */
function offersVaultDeposit(
  strategy: Pick<EarnDepositFundingStrategy, "capabilities" | "provider" | "status">
): boolean {
  return (
    strategy.status === "active" &&
    earnDepositStyle(strategy.provider) === "vault_direct" &&
    strategy.capabilities.deposit
  );
}

/** The API's deposit mint first, followed by eligible swap sources in picker order. */
export function earnDepositFundingMints(strategy: EarnDepositFundingStrategy): readonly string[] {
  const depositMint = strategy.depositMints[0];
  if (!strategy.fundable || !offersVaultDeposit(strategy) || depositMint === undefined) return [];
  if (earnProviderDepositSettlement(strategy.provider) !== "atomic") return [depositMint];

  const swapSources = earnSwapSourceTokens(strategy.hostCluster);
  return [
    depositMint,
    ...swapSources.map(({ mint }) => mint).filter((mint) => mint !== depositMint),
  ];
}

/**
 * Which providers this module drives, and whether a deposit is offered.
 *
 * **This file carries no `"use client"` directive, and that is the whole reason
 * it exists.** A Server Component importing a value from a client module
 * receives a client-reference PROXY, not the value. The proxy is an object, so
 * a server-side guard on such a constant is always truthy and silently never
 * fires. Typecheck passes (the types are right) and unit tests pass (they mock
 * the module), so only a browser catches it.
 *
 * Keep server-readable gates here. Anything that needs a hook, SWR, or
 * `window` belongs in `earn-data.ts`; client callers import the gates
 * from this file directly, never through that client module.
 */

/**
 * Static client-visible gates for opening a vault position. Provider
 * configuration remains API-authoritative because it is request-scoped and
 * must not be guessed in the browser.
 */
export function earnVaultDepositAvailability(
  strategy: EarnStrategyWithCapabilities,
  environment: SdpEnvironment,
  providerAccess: EarnProviderAccess | null
): EarnVaultDepositAvailability {
  // `fundable` is the server's answer to the cluster question and ONLY that
  // question (@sdp/types doc): false is definitive — the instrument does not
  // exist on this environment's cluster. Answered before the generic collapse
  // below, and deliberately first, so a mirrored mainnet row in sandbox
  // (PRO-1742) names the one reason that can never change under it instead of
  // reading as a bare "Unavailable". No cluster comparison happens here — the
  // consumer renders `strategy.hostCluster`, the server derived the verdict.
  if (!strategy.fundable) {
    return "cluster_unavailable";
  }
  // The API's answer from the organization's declared jurisdiction and the
  // provider's terms (discovery `depositUnavailableReason`); the browser never
  // re-derives it. Ahead of the collapse below, which
  // `capabilities.deposit: false` would otherwise answer.
  if (strategy.capabilities.depositUnavailableReason === "region_unavailable") {
    return "region_unavailable";
  }
  if (!offersVaultDeposit(strategy)) {
    return "strategy_unavailable";
  }
  if (!isVaultDirectDepositEnabled(environment, strategy.provider)) {
    return "environment_unavailable";
  }
  if (providerAccess === null) {
    return "access_unavailable";
  }

  // SAFETY: `strategy.provider` is an open read-model string.
  // `isVaultDirectDepositEnabled` above fails an unknown provider closed, so a
  // value that reaches this cast is a registered provider.
  const entry = providerAccess[strategy.provider as EarnProviderId];
  if (entry === undefined) {
    return "access_unavailable";
  }
  // Earn has no organization gate (ADR 0002): only the deployment's credentials
  // and whether it runs the provider can refuse the deposit here.
  if (!entry.configured) return "provider_not_configured";
  if (!entry.enabled) return "provider_disabled";
  return "available";
}

/**
 * The ONE environment whose projects may open a deposit with this provider, or
 * `undefined` when neither or both may. "environment_unavailable" is a verdict
 * about the current project; this names the other side so a label can say
 * "Production only" for Jupiter and Ondo instead of the sandbox-era default.
 */
export function earnVaultDepositOnlyEnvironment(provider: string): SdpEnvironment | undefined {
  const sandbox = isVaultDirectDepositEnabled("sandbox", provider);
  const production = isVaultDirectDepositEnabled("production", provider);
  if (sandbox === production) return undefined;
  return sandbox ? "sandbox" : "production";
}
