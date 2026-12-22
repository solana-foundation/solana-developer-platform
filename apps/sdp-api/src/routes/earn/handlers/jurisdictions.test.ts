import { earnShelfEntries } from "@sdp/types/earn-shelf";
import type { EarnJurisdictionOverride } from "@sdp/types/organization-entitlements";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { describe, expect, it } from "vitest";
import {
  decideEarnJurisdiction,
  EARN_PROVIDER_JURISDICTION_RULES,
  EARN_STRATEGY_JURISDICTION_RULES,
  type EarnProviderJurisdictionPolicy,
  earnJurisdictionRulesFor,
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

  it("a provider-wide override admits every route of that provider, whatever the country", () => {
    const overrides: EarnJurisdictionOverride[] = ["jupiter_lend"];
    for (const countryCode of ["SG", "US"]) {
      expect(decideEarnJurisdiction({ ...JUPITER, countryCode, overrides })).toEqual({
        available: true,
        override: true,
      });
    }
    // Bound to the provider.
    expect(
      decideEarnJurisdiction({
        provider: "kamino",
        providerReference: "vault",
        countryCode: "US",
        overrides,
      })
    ).toMatchObject({ available: false, reason: "jurisdiction_prohibited" });
    // Never an undeclared organization.
    expect(decideEarnJurisdiction({ ...JUPITER, countryCode: null, overrides })).toEqual({
      available: false,
      reason: "jurisdiction_undeclared",
    });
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

  it("Jupiter refuses TW (its Terms' 'Republic of China') and CN (Lend's Restricted Territory)", () => {
    for (const countryCode of ["TW", "CN"]) {
      expect(decideEarnJurisdiction({ ...JUPITER, countryCode, overrides: [] })).toMatchObject({
        available: false,
        reason: "jurisdiction_prohibited",
      });
    }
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

  it("Hastra refuses US territories and the jurisdictions named in its terms", () => {
    const route = { provider: "hastra", providerReference: "prime" } as const;
    for (const countryCode of [
      "US",
      "PR",
      "BY",
      "CF",
      "CD",
      "UA",
      "LY",
      "SO",
      "SD",
      "SS",
      "YE",
      "ZW",
    ]) {
      expect(decideEarnJurisdiction({ ...route, countryCode, overrides: [] }), countryCode).toEqual(
        { available: false, reason: "jurisdiction_prohibited" }
      );
    }
    expect(decideEarnJurisdiction({ ...route, countryCode: "AE", overrides: [] })).toEqual({
      available: true,
      override: false,
    });
    expect(decideEarnJurisdiction({ ...route, countryCode: "IR", overrides: ["hastra"] })).toEqual({
      available: false,
      reason: "jurisdiction_sanctioned",
    });
  });

  it("both Veda PRIME vaults refuse the US and its territories; other Veda routes do not", () => {
    expect(VEDA_MAINNET_VAULTS).toHaveLength(2);
    for (const vault of VEDA_MAINNET_VAULTS) {
      const route = { provider: "veda", providerReference: vault.vaultStateAddress } as const;
      for (const countryCode of ["US", "PR", "GU", "VI", "AS", "MP", "UM"]) {
        expect(decideEarnJurisdiction({ ...route, countryCode, overrides: [] })).toEqual({
          available: false,
          reason: "jurisdiction_prohibited",
        });
      }
      expect(decideEarnJurisdiction({ ...route, countryCode: "AE", overrides: [] })).toEqual({
        available: true,
        override: false,
      });
      // An operator override still admits the route.
      expect(
        decideEarnJurisdiction({
          ...route,
          countryCode: "US",
          overrides: [`veda:${vault.vaultStateAddress}`],
        })
      ).toEqual({ available: true, override: true });
    }
    expect(
      decideEarnJurisdiction({
        provider: "veda",
        providerReference: "other",
        countryCode: "US",
        overrides: [],
      })
    ).toEqual({ available: true, override: false });
  });

  it("a route override admits that route only; a set lists several", () => {
    const overrides: EarnJurisdictionOverride[] = ["jupiter_lend:usdt", "ondo:usdy"];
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
          overrides: ["ondo"],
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

  it("a vetted business's API key is admitted wherever the business declared, sanctions aside", () => {
    for (const route of [ONDO, JUPITER, { provider: "plume", providerReference: "x" } as const]) {
      expect(
        decideEarnJurisdiction({ ...route, countryCode: "US", overrides: [], apiExempt: true })
      ).toEqual({ available: true, override: false, apiExemption: true });
    }
    for (const countryCode of SANCTIONED_JURISDICTIONS) {
      expect(
        decideEarnJurisdiction({ ...ONDO, countryCode, overrides: ["ondo"], apiExempt: true })
      ).toEqual({ available: false, reason: "jurisdiction_sanctioned" });
    }
    expect(
      decideEarnJurisdiction({ ...ONDO, countryCode: null, overrides: [], apiExempt: true })
    ).toEqual({ available: false, reason: "jurisdiction_undeclared" });
    expect(
      decideEarnJurisdiction({ ...ONDO, countryCode: "US", overrides: [], apiExempt: false })
    ).toMatchObject({ available: false, reason: "jurisdiction_prohibited" });
  });

  it("Plume refuses the jurisdictions on Nest's restriction page and admits others", () => {
    const route = { provider: "plume", providerReference: "x" } as const;
    for (const countryCode of [
      "US",
      "PR",
      "SG",
      "CY",
      "GE",
      "UA",
      "MH",
      "LB",
      "ET",
      "AO",
      "RU",
      "VE",
    ]) {
      expect(decideEarnJurisdiction({ ...route, countryCode, overrides: [] }), countryCode).toEqual(
        { available: false, reason: "jurisdiction_prohibited" }
      );
    }
    for (const countryCode of ["AE", "GB", "DE", "CH", "HK", "BR"]) {
      expect(decideEarnJurisdiction({ ...route, countryCode, overrides: [] }), countryCode).toEqual(
        { available: true, override: false }
      );
    }
    expect(decideEarnJurisdiction({ ...route, countryCode: "KP", overrides: ["plume"] })).toEqual({
      available: false,
      reason: "jurisdiction_sanctioned",
    });
  });

  it("an unreviewed provider refuses until reviewed or overridden", () => {
    const route = { provider: "upshift", providerReference: "x" } as const;
    expect(EARN_PROVIDER_JURISDICTION_RULES.upshift).toBeNull();
    expect(decideEarnJurisdiction({ ...route, countryCode: "AE", overrides: [] })).toMatchObject({
      reason: "terms_unreviewed",
    });
    expect(
      decideEarnJurisdiction({
        ...route,
        countryCode: "AE",
        overrides: ["upshift"],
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
    const rules: readonly EarnProviderJurisdictionPolicy[] = [
      ...Object.values(EARN_PROVIDER_JURISDICTION_RULES),
      ...Object.values(EARN_STRATEGY_JURISDICTION_RULES).filter((rule) => rule !== undefined),
    ];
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

describe("earnJurisdictionRulesFor", () => {
  const FLOOR = [...SANCTIONED_JURISDICTIONS].sort();

  it("publishes exactly the countries the gate refuses, sanctions included", () => {
    const rules = earnJurisdictionRulesFor(ONDO.provider, ONDO.providerReference);
    expect(rules.basis).toBe("provider_terms");
    expect(rules.prohibited).toEqual([...rules.prohibited].sort());
    for (const country of FLOOR) expect(rules.prohibited).toContain(country);
    for (const country of rules.prohibited) {
      expect(
        decideEarnJurisdiction({ ...ONDO, countryCode: country, overrides: [] })
      ).toMatchObject({ available: false });
    }
    expect(rules.qualifiedOnly).toContain("SG");
    expect(decideEarnJurisdiction({ ...ONDO, countryCode: "SG", overrides: [] })).toMatchObject({
      available: true,
    });
  });

  it("adds a route's rule to its provider's", () => {
    const vault = VEDA_MAINNET_VAULTS[0];
    if (!vault) throw new Error("missing Veda vault");
    expect(earnJurisdictionRulesFor("veda", vault.vaultStateAddress).prohibited).toContain("US");
    expect(earnJurisdictionRulesFor("veda", "another-vault").prohibited).not.toContain("US");
  });

  it("lists only the sanctioned floor where the provider screens or nobody has reviewed", () => {
    expect(earnJurisdictionRulesFor("wisdomtree", "any")).toEqual({
      basis: "provider_screens",
      prohibited: FLOOR,
      qualifiedOnly: [],
    });
    expect(earnJurisdictionRulesFor("upshift", "any")).toEqual({
      basis: "unreviewed",
      prohibited: FLOOR,
      qualifiedOnly: [],
    });
  });
});
