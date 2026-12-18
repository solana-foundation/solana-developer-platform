import { describe, expect, it } from "vitest";
import {
  type EarnJurisdictionFacts,
  earnJurisdictionCredentialOf,
  earnJurisdictionVerdict,
} from "./jurisdiction-gate";

const ONDO = { provider: "ondo", providerReference: "usdy" } as const;
const VETTED_US: EarnJurisdictionFacts = { countryCode: "US", overrides: [], apiExempt: true };

describe("earnJurisdictionVerdict", () => {
  it("lets only an API key use a vetted business's exemption; a dashboard session stays gated", () => {
    expect(earnJurisdictionVerdict(VETTED_US, "production", ONDO, "api_key")).toEqual({
      available: true,
      override: false,
      apiExemption: true,
    });
    expect(earnJurisdictionVerdict(VETTED_US, "production", ONDO, "dashboard")).toEqual({
      available: false,
      reason: "jurisdiction_prohibited",
    });
  });

  it("gives an unvetted organization's API key no exemption", () => {
    expect(
      earnJurisdictionVerdict({ ...VETTED_US, apiExempt: false }, "production", ONDO, "api_key")
    ).toMatchObject({ available: false, reason: "jurisdiction_prohibited" });
  });

  it("never gates a sandbox project", () => {
    expect(
      earnJurisdictionVerdict({ ...VETTED_US, apiExempt: false }, "sandbox", ONDO, "dashboard")
    ).toEqual({ available: true, override: false });
  });
});

describe("earnJurisdictionCredentialOf", () => {
  it("reads an API key from a request or a recorded principal, and nothing else", () => {
    expect(earnJurisdictionCredentialOf({ authType: "api_key" })).toBe("api_key");
    expect(earnJurisdictionCredentialOf({ authType: "clerk" })).toBe("dashboard");
    expect(earnJurisdictionCredentialOf({ kind: "api_key" })).toBe("api_key");
    for (const kind of ["member", "mandate", "payment_request"] as const) {
      expect(earnJurisdictionCredentialOf({ kind })).toBe("dashboard");
    }
  });
});
