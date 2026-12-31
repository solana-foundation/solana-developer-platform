import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { earnVaultDepositAvailability } from "./earn-deposit-availability";

const strategy: EarnStrategy & Pick<EarnCoreStrategy, "capabilities"> = {
  ...earnStrategyParticipation("kamino"),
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
  it("requires discovery, the strategy and the environment to all allow deposits", () => {
    expect(earnVaultDepositAvailability(strategy, "sandbox")).toBe("available");
    // Kamino and Veda deposits open in production too (PRO-1986, PRO-1777);
    // the environment gate now bites a mainnet-only provider, Jupiter Lend,
    // from a sandbox project.
    expect(
      earnVaultDepositAvailability({ ...strategy, hostCluster: "mainnet-beta" }, "production")
    ).toBe("available");
    expect(
      earnVaultDepositAvailability(
        { ...strategy, provider: "jupiter_lend", hostCluster: "mainnet-beta" },
        "sandbox"
      )
    ).toBe("environment_unavailable");
    // Discovery's own answer: SDP can't build the deposit, as without the provider's credentials.
    expect(
      earnVaultDepositAvailability(
        {
          ...strategy,
          capabilities: {
            deposit: false,
            withdraw: true,
            depositEligibilityOnboarding: null,
            depositUnavailableReason: "adapter_unavailable",
          },
        },
        "sandbox"
      )
    ).toBe("strategy_unavailable");
    expect(earnVaultDepositAvailability({ ...strategy, fundable: false }, "sandbox")).toBe(
      "cluster_unavailable"
    );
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
        "production"
      )
    ).toBe("region_unavailable");
  });

  it("answers the cluster reason first — the one fact that cannot change under the row", () => {
    // A mirrored mainnet row (PRO-1742) that is ALSO paused still names the
    // cluster: the pause is transient, the instrument's home cluster is not.
    expect(
      earnVaultDepositAvailability(
        { ...strategy, fundable: false, hostCluster: "mainnet-beta", status: "paused" },
        "sandbox"
      )
    ).toBe("cluster_unavailable");
    // And it outranks the environment gate too: a non-fundable row in
    // production is cluster-shaped, not environment-shaped.
    expect(earnVaultDepositAvailability({ ...strategy, fundable: false }, "production")).toBe(
      "cluster_unavailable"
    );
  });

  it("offers Jupiter Lend on production while its mirrored sandbox row stays browse-only", () => {
    const jupiter = {
      ...strategy,
      provider: "jupiter_lend",
      hostCluster: "mainnet-beta" as const,
    };

    expect(earnVaultDepositAvailability(jupiter, "production")).toBe("available");
    expect(earnVaultDepositAvailability({ ...jupiter, fundable: false }, "sandbox")).toBe(
      "cluster_unavailable"
    );
  });

  it("keeps an off-shelf Ondo row unavailable", () => {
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

    expect(earnVaultDepositAvailability(ondo, "production")).toBe("strategy_unavailable");
    expect(earnVaultDepositAvailability({ ...ondo, fundable: false }, "sandbox")).toBe(
      "cluster_unavailable"
    );
  });
});
