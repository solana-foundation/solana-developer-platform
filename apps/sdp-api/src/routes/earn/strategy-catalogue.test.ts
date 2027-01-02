import {
  earnStrategyParticipationSchema,
  UNKNOWN_EARN_STRATEGY_PARTICIPATION,
} from "@sdp/types/earn-participation";
import { earnShelfEntries } from "@sdp/types/earn-shelf";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { JUPITER_LEND_MARKETS } from "@sdp/types/jupiter-lend-programs";
import { EARN_PROVIDERS, earnStrategyParticipation } from "@sdp/types/provider-access";
import { describe, expect, it } from "vitest";
import type { EarnStrategyRow } from "@/db/repositories/earn.repository";
import {
  areEarnFiguresFresh,
  EARN_CATALOGUE_FIGURES_MAX_AGE_MS,
  EARN_LIVE_METRICS_MAX_AGE_MS,
} from "@/services/earn/strategy-figure-freshness";
import { earnShelfAdmission, mapToEarnStrategy } from "./strategy-catalogue";

const hastraRow: EarnStrategyRow = {
  id: "earn_strategy_hastra_prime",
  provider: "hastra",
  provider_reference: "3b8X44fLF9ooXaUm3hhSgjpmVs6rZZ3pPoGnGahc3Uu7",
  name: "Hastra PRIME",
  display_name: "Hastra PRIME",
  source_kind: "rwa",
  underlying_source: "figure-democratized-prime-home-equity",
  deposit_mints: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
  share_mint: "3b8X44fLF9ooXaUm3hhSgjpmVs6rZZ3pPoGnGahc3Uu7",
  apy_type: "variable",
  current_apy: null,
  metrics_observed_at: null,
  catalogue_observed_at: null,
  figures_status: "observed",
  liquidity_term: "delayed",
  redemption_delay_days: null,
  risk_metadata: {},
  status: "active",
  catalogue_delisted_at: null,
  host_cluster: "mainnet-beta",
  environment: "production",
  created_at: "2026-09-22T00:00:00.000Z",
  updated_at: "2026-09-22T00:00:00.000Z",
};

describe("mapToEarnStrategy Hastra withdrawal metadata", () => {
  it("publishes no DEX floor by default or when the Jupiter key is missing", () => {
    expect(mapToEarnStrategy(hastraRow, "production", {}).withdrawalSlippage).toBeNull();
    expect(
      mapToEarnStrategy(hastraRow, "production", {
        EARN_HASTRA_DEX_EXIT_ENABLED: "true",
      }).withdrawalSlippage
    ).toBeNull();
  });

  it("publishes the DEX floor only when the optional rail is fully configured", () => {
    expect(
      mapToEarnStrategy(hastraRow, "production", {
        EARN_HASTRA_DEX_EXIT_ENABLED: "true",
        JUPITER_SWAP_API_KEY: "jup_test_key",
      }).withdrawalSlippage
    ).toEqual({ quoteRequired: true, defaultToleranceBps: 50 });
  });
});

describe("mapToEarnStrategy sponsorship metadata", () => {
  it.each(JUPITER_LEND_MARKETS)(
    "reports direct custody eligibility for jl$symbol independently of swap funding",
    (market) => {
      const row = {
        ...hastraRow,
        provider: "jupiter_lend",
        provider_reference: market.assetMint,
        deposit_mints: [market.assetMint],
        share_mint: market.shareMint,
      };
      const env = {
        EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
        KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
      };
      expect(
        mapToEarnStrategy(row, "production", {
          ...env,
          EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: "true",
        }).feeSponsored
      ).toBe(false);
      expect(
        mapToEarnStrategy(row, "production", {
          ...env,
          EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: "true",
        }).feeSponsored
      ).toBe(true);
    }
  );

  it("advertises sponsorship for fundable mainnet Kamino strategies when enabled", () => {
    const env = {
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
    };
    const kaminoRow = { ...hastraRow, provider: "kamino" };

    expect(mapToEarnStrategy(kaminoRow, "production", env).feeSponsored).toBe(true);
    expect(mapToEarnStrategy(hastraRow, "production", env).feeSponsored).toBe(false);
    expect(mapToEarnStrategy(kaminoRow, "sandbox", env).feeSponsored).toBe(false);
  });
});

describe("earnShelfAdmission", () => {
  const NOW = Date.parse("2026-12-14T12:00:00.000Z");
  // A real shelf entry, so the TVL classification is reached without mocking
  // the shelf: the row is listed and only its TVL figure decides.
  const entry = earnShelfEntries("mainnet-beta").find(({ provider }) => provider === "kamino");
  if (entry === undefined) throw new Error("Expected a mainnet Kamino shelf entry");
  const row = (riskMetadata: EarnStrategyRow["risk_metadata"]): EarnStrategyRow => ({
    ...hastraRow,
    provider: entry.provider,
    provider_reference: entry.providerReference,
    risk_metadata: riskMetadata,
    metrics_observed_at: new Date(NOW).toISOString(),
  });

  it("lists a Veda strategy on the shelf with no figure, a stale stamp or a small one", () => {
    const veda = earnShelfEntries("mainnet-beta").find(({ provider }) => provider === "veda");
    if (veda === undefined) throw new Error("Expected a mainnet Veda shelf entry");
    const vedaRow = (overrides: Partial<EarnStrategyRow>): EarnStrategyRow => ({
      ...row({}),
      provider: veda.provider,
      provider_reference: veda.providerReference,
      ...overrides,
    });
    expect(earnShelfAdmission(vedaRow({}), NOW)).toBe("listed");
    expect(earnShelfAdmission(vedaRow({ metrics_observed_at: null }), NOW)).toBe("listed");
    expect(earnShelfAdmission(vedaRow({ risk_metadata: { tvlUsd: 6 } }), NOW)).toBe("listed");
    expect(earnShelfAdmission(vedaRow({ provider_reference: "not-on-the-shelf" }), NOW)).toBe(
      "off_shelf"
    );
  });

  it("admits a figure at or above the floor", () => {
    expect(earnShelfAdmission(row({ tvlUsd: 10_000_000 }), NOW)).toBe("listed");
    expect(earnShelfAdmission(row({ tvlUsd: 10_000_000.01 }), NOW)).toBe("listed");
  });

  it("classifies a comparable figure below the floor as low_tvl", () => {
    expect(earnShelfAdmission(row({ tvlUsd: 9_999_999.99 }), NOW)).toBe("low_tvl");
    expect(earnShelfAdmission(row({ tvlUsd: 0 }), NOW)).toBe("low_tvl");
  });

  it.each([
    undefined,
    null,
    "10000000",
    true,
    [],
    {},
    Number.NaN,
    Number.POSITIVE_INFINITY,
    // Above JavaScript's safe range the figure is a metadata error, not a
    // huge balance: it says nothing about vault size, so it is no figure to
    // compare — never `low_tvl`.
    1e30,
  ])("classifies a figure admission cannot compare as missing_tvl: %j", (tvlUsd) => {
    expect(earnShelfAdmission(row({ tvlUsd }), NOW)).toBe("missing_tvl");
  });

  it("refuses a figure older than its source's refresh bound as stale_tvl", () => {
    // Kamino's figures come from the five-minute metrics refresh on mainnet.
    const observed = (ageMs: number) => ({
      ...row({ tvlUsd: 50_000_000 }),
      metrics_observed_at: new Date(NOW - ageMs).toISOString(),
    });
    expect(earnShelfAdmission(observed(EARN_LIVE_METRICS_MAX_AGE_MS), NOW)).toBe("listed");
    expect(earnShelfAdmission(observed(EARN_LIVE_METRICS_MAX_AGE_MS + 1), NOW)).toBe("stale_tvl");
    expect(
      earnShelfAdmission({ ...row({ tvlUsd: 50_000_000 }), metrics_observed_at: null }, NOW)
    ).toBe("stale_tvl");
  });

  it("refuses a row awaiting its first metrics refresh as stale_tvl", () => {
    expect(
      earnShelfAdmission(
        {
          ...row({ tvlUsd: 50_000_000 }),
          metrics_observed_at: new Date(NOW).toISOString(),
          figures_status: "awaiting_metrics",
        },
        NOW
      )
    ).toBe("stale_tvl");
  });

  it("gives a row only the catalogue rewrites the catalogue's bound", () => {
    // Veda reports no live metrics, so its figures refresh with the hourly sync. Veda now skips
    // the TVL check at admission, so the bound is read from the freshness rule itself.
    const observed = (ageMs: number) => ({
      ...row({ tvlUsd: 50_000_000 }),
      provider: "veda",
      metrics_observed_at: new Date(NOW - ageMs).toISOString(),
    });
    expect(areEarnFiguresFresh(observed(EARN_CATALOGUE_FIGURES_MAX_AGE_MS), NOW)).toBe(true);
    expect(areEarnFiguresFresh(observed(EARN_CATALOGUE_FIGURES_MAX_AGE_MS + 1), NOW)).toBe(false);
  });

  it("reports a stale figure as stale_tvl even when it is below the floor", () => {
    expect(earnShelfAdmission({ ...row({ tvlUsd: 1_000 }), metrics_observed_at: null }, NOW)).toBe(
      "stale_tvl"
    );
  });

  it("exempts a devnet shelf row from the floor", () => {
    const devnetEntry = earnShelfEntries("devnet").find(({ provider }) => provider === "kamino");
    if (devnetEntry === undefined) throw new Error("Expected a devnet Kamino shelf entry");
    expect(
      earnShelfAdmission({
        ...hastraRow,
        host_cluster: "devnet",
        provider: devnetEntry.provider,
        provider_reference: devnetEntry.providerReference,
        risk_metadata: {},
      })
    ).toBe("listed");
  });
});

describe("strategy participation metadata", () => {
  it.each(EARN_PROVIDERS)("declares all participation fields for %s", (provider) => {
    const metadata = earnStrategyParticipationSchema.parse(earnStrategyParticipation(provider));
    expect(Object.keys(metadata).sort()).toEqual([
      "geographicallyRestricted",
      "requiresKyb",
      "requiresKyc",
      "termsUrl",
    ]);
    expect(metadata.termsUrl).toMatch(/^https:\/\//);
  });

  it("reports confirmed WisdomTree requirements without claiming wallet approval", () => {
    expect(earnStrategyParticipation("wisdomtree")).toEqual({
      requiresKyc: true,
      requiresKyb: true,
      geographicallyRestricted: true,
      termsUrl: "https://www.wisdomtreeconnect.com/terms-of-service",
    });
  });

  it("keeps unknown provider requirements unknown", () => {
    expect(earnStrategyParticipation("unregistered-provider")).toEqual({
      requiresKyc: null,
      requiresKyb: null,
      geographicallyRestricted: null,
      termsUrl: null,
    });
  });

  it("does not infer no KYC from permissionless execution or a missing live check", () => {
    for (const provider of ["veda", "kamino", "jupiter_lend", "ondo", "hastra", "plume"]) {
      expect(earnStrategyParticipation(provider).requiresKyc).toBeNull();
      expect(earnStrategyParticipation(provider).requiresKyb).toBeNull();
    }
  });

  it.each([null, { requiresKyc: false }, { requiresKyc: "false", unexpected: true }])(
    "uses provider defaults regardless of unused stored participation metadata %j",
    (participation) => {
      const strategy = mapToEarnStrategy(
        { ...hastraRow, provider: "wisdomtree", risk_metadata: { participation } },
        "production",
        {}
      );
      expect(strategy).toMatchObject(earnStrategyParticipation("wisdomtree"));
    }
  );

  it.each([
    "javascript:alert(1)",
    "data:text/html,test",
    "http://example.com/terms",
    "https:",
    "https://",
  ])("refuses a terms URL without HTTPS and a hostname: %s", (termsUrl) => {
    expect(
      earnStrategyParticipationSchema.safeParse({
        ...UNKNOWN_EARN_STRATEGY_PARTICIPATION,
        termsUrl,
      }).success
    ).toBe(false);
  });

  it("accepts explicitly unknown values for every participation field", () => {
    expect(
      earnStrategyParticipationSchema.safeParse(UNKNOWN_EARN_STRATEGY_PARTICIPATION).success
    ).toBe(true);
  });
});

describe("mapToEarnStrategy provider figures", () => {
  const read = (provider: string, risk_metadata: EarnStrategyRow["risk_metadata"]) =>
    mapToEarnStrategy({ ...hastraRow, provider, risk_metadata }, "production", {});

  it.each([...EARN_PROVIDERS, "unregistered-provider"])(
    "answers null, never zero or absent, for what %s stored nothing about",
    (provider) => {
      expect(read(provider, {})).toMatchObject(UNPUBLISHED_EARN_STRATEGY_FACTS);
    }
  );

  it.each([
    ["kamino", { managementFeeBps: 25, performanceFeeBps: 1_000 }],
    ["veda", { platformFeeBps: 25, performanceFeeBps: 1_000 }],
  ])("names the fees %s stores under its own keys", (provider, stored) => {
    expect(read(provider, { tvlUsd: 31_000_000.5, ...stored })).toMatchObject({
      tvlUsd: "31000000.5",
      curator: null,
      managementFeeBps: 25,
      performanceFeeBps: 1_000,
    });
  });

  it("keeps a zero fee apart from a fee nobody published", () => {
    expect(read("kamino", { managementFeeBps: 0 })).toMatchObject({
      managementFeeBps: 0,
      performanceFeeBps: null,
    });
  });

  it("claims no fee for a provider that publishes none, whatever its metadata holds", () => {
    expect(
      read("hastra", { curator: "hastra", tvlUsd: 0, managementFeeBps: 50, performanceFeeBps: 50 })
    ).toMatchObject({ ...UNPUBLISHED_EARN_STRATEGY_FACTS, tvlUsd: "0", curator: "hastra" });
  });

  it.each([
    { tvlUsd: "31000000", managementFeeBps: "25", performanceFeeBps: 12.5 },
    { tvlUsd: -1, curator: "", managementFeeBps: -25, performanceFeeBps: null },
    { tvlUsd: 1e-7, managementFeeBps: true, performanceFeeBps: {} },
    { tvlUsd: Number.MAX_VALUE, managementFeeBps: [], performanceFeeBps: "none" },
  ])("reads a value of the wrong type or range as unpublished: %j", (stored) => {
    expect(read("kamino", stored)).toMatchObject(UNPUBLISHED_EARN_STRATEGY_FACTS);
  });
});

describe("mapToEarnStrategy withdrawal slippage defaults", () => {
  it.each([
    ["veda", { quoteRequired: true, defaultToleranceBps: null }],
    ["jupiter_lend", { quoteRequired: true, defaultToleranceBps: null }],
    ["ondo", { quoteRequired: true, defaultToleranceBps: 50 }],
    ["kamino", null],
  ])("%s publishes %o", (provider, expected) => {
    expect(
      mapToEarnStrategy({ ...hastraRow, provider }, "production", {}).withdrawalSlippage
    ).toEqual(expected);
  });
});
