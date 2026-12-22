import { describe, expect, it } from "vitest";
import { updateOrgSchema } from "./schemas";

describe("updateOrgSchema settings", () => {
  it("rejects a removed settings key", () => {
    expect(updateOrgSchema.safeParse({ settings: { rpcProvider: "x" } })).toMatchObject({
      success: false,
      error: {
        issues: [{ code: "unrecognized_keys", keys: ["rpcProvider"], path: ["settings"] }],
      },
    });
  });

  it("never lets an organization write the operator-only entitlements Clerk syncs", () => {
    for (const settings of [
      { previewModules: ["earn"] },
      { enableProductionProject: true },
      { earnJurisdictionOverrides: ["ondo"] },
      { earnApiJurisdictionExempt: true },
      { termsAcceptanceExempt: true },
    ]) {
      expect(updateOrgSchema.safeParse({ settings }).success, JSON.stringify(settings)).toBe(false);
    }
  });

  it("accepts the default environment", () => {
    const input = { settings: { defaultEnvironment: "sandbox" } };

    expect(updateOrgSchema.parse(input)).toEqual(input);
  });
});

describe("updateOrgSchema name", () => {
  it("trims a rename the way create does, and refuses a blank one", () => {
    expect(updateOrgSchema.parse({ name: "  Acme Holdings " })).toEqual({ name: "Acme Holdings" });
    expect(updateOrgSchema.safeParse({ name: "   " }).success).toBe(false);
  });
});
