import {
  EARN_SHELF_PROVIDERS,
  type EarnShelf,
  earnShelfEntries,
  earnShelfPredicates,
  isEarnProviderOnShelf,
  isOnEarnShelf,
} from "@sdp/types/earn-shelf";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import { JUPITER_LEND_USDT } from "@sdp/types/jupiter-lend-programs";
import { ONDO_DEPLOYMENTS } from "@sdp/types/ondo-programs";
import {
  EARN_PROVIDER_DEPLOYED_CLUSTERS,
  EARN_PROVIDERS,
  type EarnProviderId,
} from "@sdp/types/provider-access";
import { VEDA_DEPLOYMENTS } from "@sdp/types/veda-programs";
import { SOLANA_CLUSTERS, type SolanaCluster } from "@sdp/types/well-known-tokens";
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
      return JUPITER_LEND_USDT.cluster === cluster ? [JUPITER_LEND_USDT.assetMint] : [];
    case "ondo": {
      const mint = ONDO_DEPLOYMENTS[cluster]?.usdyMint;
      return mint ? [mint] : [];
    }
    case "hastra": {
      const mint = HASTRA_DEPLOYMENTS[cluster]?.primeMint;
      return mint ? [mint] : [];
    }
    case "kamino":
      return undefined;
    case "upshift":
    case "perena":
    case "wisdomtree":
    case "plume":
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

  it("offers exactly the providers that have entries", () => {
    expect(EARN_SHELF_PROVIDERS).toEqual(
      EARN_PROVIDERS.filter((provider) => SHELF_ROWS.some((row) => row.provider === provider))
    );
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

  it("reads unknown clusters and providers, including prototype keys, as off the shelf", () => {
    for (const [hostCluster, provider] of [
      ["testnet", "kamino"],
      ["devnet", "unknown"],
      ["devnet", "constructor"],
      ["toString", "kamino"],
    ]) {
      expect(
        predicates.isOnEarnShelf({ hostCluster, provider, providerReference: "devnet-vault" })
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

  it("answers the shipped shelf through the module's own exports", () => {
    const [first] = SHELF_ROWS;
    if (!first) throw new Error("the shipped shelf is empty");
    expect(
      isOnEarnShelf({
        hostCluster: first.cluster,
        provider: first.provider,
        providerReference: first.providerReference,
      })
    ).toBe(true);
    expect(isEarnProviderOnShelf(first.provider)).toBe(true);
  });
});
