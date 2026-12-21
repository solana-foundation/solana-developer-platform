import {
  EARN_TVL_FIGURE_EXEMPT_PROVIDERS,
  EARN_TVL_FLOOR_EXEMPT_PROVIDERS,
  type EarnShelf,
  earnShelfEntries,
  earnShelfPredicates,
  hasEarnDepositTvl,
  isComparableEarnTvlUsd,
} from "@sdp/types/earn-shelf";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import { JUPITER_LEND_MARKETS } from "@sdp/types/jupiter-lend-programs";
import { ONDO_DEPLOYMENTS } from "@sdp/types/ondo-programs";
import { PLUME_VAULTS } from "@sdp/types/plume-programs";
import { EARN_PROVIDER_DEPLOYED_CLUSTERS, type EarnProviderId } from "@sdp/types/provider-access";
import { VEDA_DEPLOYMENTS } from "@sdp/types/veda-programs";
import { SOLANA_CLUSTERS, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { wisdomTreeFundsForCluster } from "@sdp/types/wisdomtree-programs";
import { describe, expect, it } from "vitest";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * The references each provider's catalogue can index on a cluster, from its
 * own deployment table. `undefined` means the provider's catalogue is not a
 * fixed table (Kamino reads a registry), so only the address shape is checked.
 */
function indexableReferences(
  provider: EarnProviderId,
  cluster: SolanaCluster
): readonly string[] | undefined {
  switch (provider) {
    case "veda":
      return VEDA_DEPLOYMENTS[cluster]?.vaultStateAddresses ?? [];
    case "jupiter_lend":
      return JUPITER_LEND_MARKETS.filter((market) => market.cluster === cluster).map(
        (market) => market.assetMint
      );
    case "ondo": {
      const mint = ONDO_DEPLOYMENTS[cluster]?.usdyMint;
      return mint ? [mint] : [];
    }
    case "hastra": {
      const mint = HASTRA_DEPLOYMENTS[cluster]?.primeMint;
      return mint ? [mint] : [];
    }
    case "wisdomtree":
      return wisdomTreeFundsForCluster(cluster).map((fund) => fund.mint);
    case "plume":
      return PLUME_VAULTS.filter((vault) => vault.cluster === cluster).map(
        (vault) => vault.shareMint
      );
    case "kamino":
      return undefined;
    case "upshift":
    case "perena":
      // No deployment table names their strategies yet, so none may be listed.
      return [];
    default: {
      const unhandled: never = provider;
      throw new Error(`No shelf rule for provider ${String(unhandled)}`);
    }
  }
}

const SHELF_ROWS = SOLANA_CLUSTERS.flatMap((cluster) =>
  earnShelfEntries(cluster).map((entry) => ({ cluster, ...entry }))
);

describe("the shipped Earn shelf", () => {
  it("lists only strategies their provider can index on that cluster", () => {
    for (const { cluster, provider, providerReference } of SHELF_ROWS) {
      expect(providerReference, `${cluster} ${provider}`).toMatch(BASE58_ADDRESS);
      expect(EARN_PROVIDER_DEPLOYED_CLUSTERS[provider], `${cluster} ${provider}`).toContain(
        cluster
      );
      const indexable = indexableReferences(provider, cluster);
      if (indexable !== undefined) {
        expect(indexable, `${cluster} ${provider} ${providerReference}`).toContain(
          providerReference
        );
      }
    }
  });

  it("lists each strategy once", () => {
    const keys = SHELF_ROWS.map((row) => `${row.cluster}:${row.provider}:${row.providerReference}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("earnShelfPredicates", () => {
  const shelf: EarnShelf = {
    devnet: { kamino: ["devnet-vault"] },
    "mainnet-beta": { veda: ["mainnet-vault"] },
  };
  const predicates = earnShelfPredicates(shelf);

  it("admits a strategy only on its own cluster and provider", () => {
    expect(
      predicates.isOnEarnShelf({
        hostCluster: "devnet",
        provider: "kamino",
        providerReference: "devnet-vault",
      })
    ).toBe(true);
    expect(
      predicates.isOnEarnShelf({
        hostCluster: "mainnet-beta",
        provider: "kamino",
        providerReference: "devnet-vault",
      })
    ).toBe(false);
    expect(
      predicates.isOnEarnShelf({
        hostCluster: "devnet",
        provider: "veda",
        providerReference: "devnet-vault",
      })
    ).toBe(false);
  });

  it("reads unknown providers, including prototype keys, as off the shelf", () => {
    for (const provider of ["unknown", "constructor", "toString"]) {
      expect(
        predicates.isOnEarnShelf({
          hostCluster: "devnet",
          provider,
          providerReference: "devnet-vault",
        })
      ).toBe(false);
    }
    expect(predicates.isEarnProviderOnShelf("constructor")).toBe(false);
  });

  it("offers a provider with entries on any cluster, and lists one cluster's pairs", () => {
    expect(predicates.EARN_SHELF_PROVIDERS).toEqual(["veda", "kamino"]);
    expect(predicates.isEarnProviderOnShelf("veda")).toBe(true);
    expect(predicates.isEarnProviderOnShelf("ondo")).toBe(false);
    expect(predicates.earnShelfEntries("devnet")).toEqual([
      { provider: "kamino", providerReference: "devnet-vault" },
    ]);
  });
});

describe("mainnet deposit TVL policy", () => {
  it.each([10_000_000, 10_000_000.01, 50_000_000])("admits reported USD TVL %s", (tvlUsd) => {
    expect(
      hasEarnDepositTvl({
        hostCluster: "mainnet-beta",
        provider: "kamino",
        riskMetadata: { tvlUsd },
      })
    ).toBe(true);
  });

  it("admits a stored 9999999.9999999999 figure by rounding to the floor as a number", () => {
    // The one eligibility decision reads stored figures as JavaScript numbers:
    // parsing this decimal yields the double 10000000, exactly the floor. The
    // listing filter must round the same way (see the postgres repository) so a
    // row admission admits is never missing from a page.
    expect(
      hasEarnDepositTvl({
        hostCluster: "mainnet-beta",
        provider: "kamino",
        riskMetadata: { tvlUsd: Number("9999999.9999999999") },
      })
    ).toBe(true);
  });

  it.each([
    undefined,
    null,
    0,
    -1,
    9_999_999.99,
    "10000000",
    true,
    [],
    {},
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1e30,
  ])("refuses unknown, malformed or insufficient mainnet USD TVL %j", (tvlUsd) => {
    expect(
      hasEarnDepositTvl({
        hostCluster: "mainnet-beta",
        provider: "kamino",
        riskMetadata: { tvlUsd },
      })
    ).toBe(false);
  });

  it("exempts devnet test vaults, including when TVL is absent or small", () => {
    for (const riskMetadata of [{}, { tvlUsd: 1 }]) {
      expect(hasEarnDepositTvl({ hostCluster: "devnet", provider: "kamino", riskMetadata })).toBe(
        true
      );
    }
  });

  it("skips the whole TVL check for a figure-exempt provider", () => {
    for (const tvlUsd of [undefined, null, -1, "10000000", 0, 6]) {
      expect(
        hasEarnDepositTvl({
          hostCluster: "mainnet-beta",
          provider: "veda",
          riskMetadata: { tvlUsd },
        })
      ).toBe(true);
    }
    expect(EARN_TVL_FIGURE_EXEMPT_PROVIDERS).toEqual(["veda"]);
  });

  it("waives only the amount for an exempt provider: any valid non-negative figure admits", () => {
    for (const tvlUsd of [0, 1, 9_999_999.99, 10_000_000]) {
      expect(
        hasEarnDepositTvl({
          hostCluster: "mainnet-beta",
          provider: "plume",
          riskMetadata: { tvlUsd },
        })
      ).toBe(true);
    }
    for (const tvlUsd of [undefined, null, -1, "10000000", Number.NaN, 1e30]) {
      expect(
        hasEarnDepositTvl({
          hostCluster: "mainnet-beta",
          provider: "plume",
          riskMetadata: { tvlUsd },
        })
      ).toBe(false);
    }
    expect(EARN_TVL_FLOOR_EXEMPT_PROVIDERS).toEqual(["plume"]);
  });

  it("compares only figures the stored schema could hold, so 1e30 is no figure at all", () => {
    // Classification reads a figure beyond JavaScript's safe range as a
    // metadata error rather than a huge balance (`missing_tvl`, never
    // `low_tvl`), matching the schema's upper bound.
    expect(isComparableEarnTvlUsd(1e30)).toBe(false);
    expect(isComparableEarnTvlUsd(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isComparableEarnTvlUsd(9_999_999.99)).toBe(true);
    expect(isComparableEarnTvlUsd(Number.NaN)).toBe(false);
    expect(isComparableEarnTvlUsd(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isComparableEarnTvlUsd("10000000")).toBe(false);
  });
});
