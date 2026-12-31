import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNKNOWN_EARN_STRATEGY_PARTICIPATION } from "@sdp/types/earn-participation";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { requiredWellKnownMint } from "./well-known-mints";

/**
 * A schema-complete strategy as Earn discovery returns it: a Kamino USDC vault on mainnet that
 * takes deposits.
 *
 * @param overrides - Fields the test cares about.
 * @returns The strategy.
 */
export function testEarnStrategy(overrides: Partial<EarnCoreStrategy> = {}): EarnCoreStrategy {
  const providerReference = overrides.providerReference ?? "vault_test";
  return {
    ...UNKNOWN_EARN_STRATEGY_PARTICIPATION,
    ...UNPUBLISHED_EARN_STRATEGY_FACTS,
    id: "earn_strategy_test",
    name: "Test USDC",
    provider: "kamino",
    providerReference,
    depositMints: [requiredWellKnownMint("USDC", "mainnet-beta")],
    sourceKind: "defi",
    apyType: "variable",
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "mainnet-beta",
    fundable: true,
    feeSponsored: false,
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    rate: {
      value: "0.05",
      measure: "apy",
      basis: "provider_reported",
      observedAt: null,
      source: { provider: "kamino", providerReference },
    },
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-12-07T10:00:00Z",
    ...overrides,
  };
}
