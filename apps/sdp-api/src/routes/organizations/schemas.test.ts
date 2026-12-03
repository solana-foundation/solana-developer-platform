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
    ]) {
      expect(updateOrgSchema.safeParse({ settings }).success, JSON.stringify(settings)).toBe(false);
    }
  });
});

describe("updateOrgSchema name", () => {
  it("refuses a name that is only whitespace", () => {
    expect(updateOrgSchema.safeParse({ name: "   " }).success).toBe(false);
  });
});
