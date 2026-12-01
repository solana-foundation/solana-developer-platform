import { earnShelfEntries } from "@sdp/types/earn-shelf";
import type { EarnJurisdictionOverride } from "@sdp/types/organization-entitlements";
import { describe, expect, it } from "vitest";
import {
  decideEarnJurisdiction,
  EARN_PROVIDER_JURISDICTION_RULES,
  type EarnProviderJurisdictionPolicy,
  PROVIDER_RUNS_ELIGIBILITY,
  SANCTIONED_JURISDICTIONS,
} from "./jurisdictions";

const ONDO = { provider: "ondo", providerReference: "usdy" } as const;
const JUPITER = { provider: "jupiter_lend", providerReference: "usdt" } as const;

describe("decideEarnJurisdiction", () => {
  it("refuses an organization that declared no jurisdiction", () => {
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: null, overrides: [] })).toEqual({
      available: false,
      reason: "jurisdiction_undeclared",
    });
  });

  it("refuses a provider's prohibited country and admits an unlisted one", () => {
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: "US", overrides: [] })).toEqual({
      available: false,
      reason: "jurisdiction_prohibited",
    });
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: "AE", overrides: [] })).toEqual({
      available: true,
      override: false,
    });
  });

  it("rules are per provider: SG is qualified-only (admitted) for Ondo and prohibited for Jupiter", () => {
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: "SG", overrides: [] })).toEqual({
      available: true,
      override: false,
    });
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "SG", overrides: [] })).toMatchObject({
      reason: "jurisdiction_prohibited",
    });
  });

  it("a provider-wide override admits every route of that provider, only for its country", () => {
    const overrides: EarnJurisdictionOverride[] = [{ countryCode: "SG", allow: ["jupiter_lend"] }];
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "SG", overrides })).toEqual({
      available: true,
      override: true,
    });
    // Bound to the country: a re-declared jurisdiction retires it.
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "US", overrides })).toMatchObject({
      available: false,
    });
    // Bound to the provider.
    const kamino = { provider: "kamino", providerReference: "vault" } as const;
    expect(
      decideEarnJurisdiction({
        ...kamino,
        countryCode: "US",
        overrides: [{ countryCode: "US", allow: ["jupiter_lend"] }],
      })
    ).toMatchObject({ available: false });
  });

  it("a provider that bars a region of a country bars the whole country", () => {
    for (const provider of ["ondo", "jupiter_lend", "kamino", "veda"] as const) {
      expect(
        decideEarnJurisdiction({
          provider,
          providerReference: "x",
          countryCode: "UA",
          overrides: [],
        })
      ).toMatchObject({ available: false, reason: "jurisdiction_prohibited" });
    }
  });

  it("Jupiter's 'Republic of China' is Taiwan, as US law treats it; CN is not listed", () => {
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "TW", overrides: [] })).toMatchObject({
      available: false,
    });
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "CN", overrides: [] })).toMatchObject({
      available: true,
    });
  });

  it("Kamino matches its website: US, UK and Panama persons are refused", () => {
    for (const countryCode of ["US", "PR", "GB", "PA"]) {
      expect(
        decideEarnJurisdiction({
          provider: "kamino",
          providerReference: "v",
          countryCode,
          overrides: [],
        })
      ).toMatchObject({ available: false, reason: "jurisdiction_prohibited" });
    }
  });

  it("a route override admits that route only; a set lists several", () => {
    const overrides: EarnJurisdictionOverride[] = [
      { countryCode: "US", allow: ["jupiter_lend:usdt", "ondo:usdy"] },
    ];
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: "US", overrides })).toMatchObject({
      available: true,
    });
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: "US", overrides })).toMatchObject({
      available: true,
    });
    expect(
      decideEarnJurisdiction({
        provider: "jupiter_lend",
        providerReference: "other",
        countryCode: "US",
        overrides,
      })
    ).toMatchObject({ available: false });
  });

  it("no override admits a sanctioned jurisdiction", () => {
    for (const countryCode of SANCTIONED_JURISDICTIONS) {
      expect(
        decideEarnJurisdiction({
          ...ONDO,
          countryCode,
          overrides: [{ countryCode, allow: ["ondo"] }],
        })
      ).toEqual({ available: false, reason: "jurisdiction_sanctioned" });
    }
  });

  it("a provider that runs its own KYC/KYB decides; SDP refuses only the sanctioned floor", () => {
    const route = { provider: "wisdomtree", providerReference: "x" } as const;
    expect(EARN_PROVIDER_JURISDICTION_RULES.wisdomtree).toBe(PROVIDER_RUNS_ELIGIBILITY);
    for (const countryCode of ["US", "GB", "SG", null]) {
      expect(decideEarnJurisdiction({ ...route, countryCode, overrides: [] })).toEqual({
        available: true,
        override: false,
      });
    }
    expect(decideEarnJurisdiction({ ...route, countryCode: "IR", overrides: [] })).toEqual({
      available: false,
      reason: "jurisdiction_sanctioned",
    });
  });

  it("an unreviewed provider refuses until reviewed or overridden", () => {
    const route = { provider: "plume", providerReference: "x" } as const;
    expect(decideEarnJurisdiction({ ...route, countryCode: "AE", overrides: [] })).toMatchObject({
      reason: "terms_unreviewed",
    });
    expect(
      decideEarnJurisdiction({
        ...route,
        countryCode: "AE",
        overrides: [{ countryCode: "AE", allow: ["plume"] }],
      })
    ).toMatchObject({ available: true, override: true });
  });
});

describe("EARN_PROVIDER_JURISDICTION_RULES", () => {
  it("every provider on the mainnet shelf has reviewed terms", () => {
    const unreviewed = earnShelfEntries("mainnet-beta").filter(
      ({ provider }) => EARN_PROVIDER_JURISDICTION_RULES[provider] === null
    );
    expect(unreviewed).toEqual([]);
  });

  it("lists only ISO 3166-1 alpha-2 codes, each once per list", () => {
    const rules: readonly EarnProviderJurisdictionPolicy[] = Object.values(
      EARN_PROVIDER_JURISDICTION_RULES
    );
    for (const rule of rules) {
      if (rule === null || rule === PROVIDER_RUNS_ELIGIBILITY) continue;
      for (const list of [rule.prohibited, rule.qualifiedOnly]) {
        expect(list.every((code) => /^[A-Z]{2}$/.test(code))).toBe(true);
        expect(new Set(list).size).toBe(list.length);
      }
      expect(rule.sources.length).toBeGreaterThan(0);
    }
  });
});
