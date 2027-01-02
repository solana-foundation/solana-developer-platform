import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { earnVaultDepositAvailability } from "./earn-deposit-availability";

const strategy: EarnStrategy & Pick<EarnCoreStrategy, "capabilities"> = {
  ...earnStrategyParticipation("kamino"),
  ...UNPUBLISHED_EARN_STRATEGY_FACTS,
  id: "earn_strategy_live",
  provider: "kamino",
  providerReference: "Kvault11111111111111111111111111111111111",
  name: "Kamino USDC Vault",
  sourceKind: "defi",
  depositMints: [SOL_MINT],
  apyType: "variable",
  liquidityTerm: "instant",
  status: "active",
  depositSlippage: null,
  withdrawalSlippage: null,
  hostCluster: "devnet",
  fundable: true,
  feeSponsored: false,
  createdAt: "2026-08-18T00:00:00.000Z",
  updatedAt: "2026-08-18T00:00:00.000Z",
  capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
};

describe("earnVaultDepositAvailability", () => {
  it("requires the strategy, environment, and provider to all allow deposits", () => {
    expect(
      earnVaultDepositAvailability(strategy, "sandbox", {
        kamino: { entitled: true, configured: true, enabled: true },
      })
    ).toBe("available");
    // Kamino and Veda deposits open in production too (PRO-1986, PRO-1777);
    // the environment gate now bites a mainnet-only provider, Jupiter Lend,
    // from a sandbox project.
    expect(
      earnVaultDepositAvailability({ ...strategy, hostCluster: "mainnet-beta" }, "production", {
        kamino: { entitled: true, configured: true, enabled: true },
      })
    ).toBe("available");
    expect(
      earnVaultDepositAvailability(
        { ...strategy, provider: "jupiter_lend", hostCluster: "mainnet-beta" },
        "sandbox",
        { jupiter_lend: { entitled: true, configured: true, enabled: true } }
      )
    ).toBe("environment_unavailable");
    expect(earnVaultDepositAvailability(strategy, "sandbox", null)).toBe("access_unavailable");
    // Discovery's own answer: the row takes no deposits.
    expect(
      earnVaultDepositAvailability(
        {
          ...strategy,
          capabilities: {
            deposit: false,
            withdraw: true,
            depositEligibilityOnboarding: null,
            depositUnavailableReason: "catalogue_only",
          },
        },
        "sandbox",
        { kamino: { entitled: true, configured: true, enabled: true } }
      )
    ).toBe("strategy_unavailable");
    expect(
      earnVaultDepositAvailability({ ...strategy, fundable: false }, "sandbox", {
        kamino: { entitled: true, configured: true, enabled: true },
      })
    ).toBe("cluster_unavailable");
  });

  it("names the region when the API reports the jurisdiction refuses the route", () => {
    expect(
      earnVaultDepositAvailability(
        {
          ...strategy,
          hostCluster: "mainnet-beta",
          capabilities: {
            deposit: false,
            withdraw: true,
            depositEligibilityOnboarding: null,
            depositUnavailableReason: "region_unavailable",
          },
        },
        "production",
        { kamino: { entitled: true, configured: true, enabled: true } }
      )
    ).toBe("region_unavailable");
  });

  it("answers the cluster reason first — the one fact that cannot change under the row", () => {
    // A mirrored mainnet row (PRO-1742) that is ALSO paused still names the
    // cluster: the pause is transient, the instrument's home cluster is not.
    expect(
      earnVaultDepositAvailability(
        { ...strategy, fundable: false, hostCluster: "mainnet-beta", status: "paused" },
        "sandbox",
        { kamino: { entitled: true, configured: true, enabled: true } }
      )
    ).toBe("cluster_unavailable");
    // And it outranks the environment gate too: a non-fundable row in
    // production is cluster-shaped, not environment-shaped.
    expect(
      earnVaultDepositAvailability({ ...strategy, fundable: false }, "production", {
        kamino: { entitled: true, configured: true, enabled: true },
      })
    ).toBe("cluster_unavailable");
  });

  it("offers Jupiter Lend on production while its mirrored sandbox row stays browse-only", () => {
    const jupiter = {
      ...strategy,
      provider: "jupiter_lend",
      hostCluster: "mainnet-beta" as const,
    };
    const access = {
      jupiter_lend: { entitled: true, configured: true, enabled: true },
    };

    expect(earnVaultDepositAvailability(jupiter, "production", access)).toBe("available");
    expect(earnVaultDepositAvailability({ ...jupiter, fundable: false }, "sandbox", access)).toBe(
      "cluster_unavailable"
    );
  });

  it("keeps an off-shelf Ondo row unavailable even for an enabled organization", () => {
    const ondo = {
      ...strategy,
      ...earnStrategyParticipation("ondo"),
      provider: "ondo",
      sourceKind: "rwa" as const,
      hostCluster: "mainnet-beta" as const,
      depositSlippage: { quoteRequired: true as const, defaultToleranceBps: 50 },
      withdrawalSlippage: { quoteRequired: true as const, defaultToleranceBps: 50 },
      // Ondo is off the Earn shelf, so discovery marks its row `catalogue_only`.
      capabilities: {
        deposit: false,
        withdraw: true,
        depositEligibilityOnboarding: null,
        depositUnavailableReason: "catalogue_only" as const,
      },
    };
    const access = {
      ondo: { entitled: true, configured: true, enabled: true },
    };

    expect(earnVaultDepositAvailability(ondo, "production", access)).toBe("strategy_unavailable");
    expect(earnVaultDepositAvailability({ ...ondo, fundable: false }, "sandbox", access)).toBe(
      "cluster_unavailable"
    );
  });

  it.each([
    [{ entitled: true, configured: false, enabled: false }, "provider_not_configured"],
    [{ entitled: true, configured: true, enabled: false }, "provider_disabled"],
    [{ entitled: true, configured: true, enabled: true }, "available"],
  ] as const)("names the first provider check %o fails as %s", (entry, availability) => {
    expect(earnVaultDepositAvailability(strategy, "sandbox", { kamino: entry })).toBe(availability);
  });

  it("treats a provider the access read omits as unverified", () => {
    expect(earnVaultDepositAvailability(strategy, "sandbox", {})).toBe("access_unavailable");
  });
});
