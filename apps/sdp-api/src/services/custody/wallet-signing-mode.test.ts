import { describe, expect, it } from "vitest";
import { createWalletSchema } from "@/routes/custody/schemas";
import { getPendingSigning } from "@/services/stores/provider-credential.store";
import { assertAutomatedWallet, validateSigningSetup } from "./wallet-signing-mode";

describe("wallet signing mode", () => {
  it("leaves legacy calls unchanged and excludes managed accounts", () => {
    expect(createWalletSchema.parse({ connectionId: "c" })).toEqual({
      connectionId: "c",
      purpose: "transfer",
    });
    expect(
      createWalletSchema.safeParse({ provider: "privy", signingMode: "automated" }).success
    ).toBe(false);
    expect(
      createWalletSchema.safeParse({
        connectionId: "c",
        signingMode: "approval_required",
        privyOwnerId: " ",
      }).success
    ).toBe(false);
  });
  it("never provisions from unreadable or incomplete pending signing data", () => {
    expect(getPendingSigning({})).toBeUndefined();
    for (const invalid of [
      "invalid JSON",
      null,
      { pendingSigning: {} },
      { pendingSigning: null },
      { pendingSigning: { signingMode: "approval_required" } },
    ]) {
      expect(() => getPendingSigning(invalid)).toThrow();
    }
  });
  it("binds approval to a Privy reviewer quorum and transfer purpose", () => {
    const setup = { signingMode: "approval_required", privyOwnerId: "q" } as const;
    expect(() => validateSigningSetup("privy", setup, "transfer")).not.toThrow();
    expect(() =>
      validateSigningSetup("privy", { signingMode: "approval_required" }, "transfer")
    ).toThrow();
    expect(() => validateSigningSetup("fireblocks", {}, "transfer")).not.toThrow();
    for (const signingMode of ["approval_required", "automated"] as const) {
      expect(() => validateSigningSetup("fireblocks", { signingMode }, "transfer")).toThrow();
    }
    expect(() => validateSigningSetup("fireblocks", setup, "transfer")).toThrow();
    expect(() => validateSigningSetup("privy", setup, "mint_authority")).toThrow();
    expect(() =>
      validateSigningSetup("privy", { ...setup, signingMode: "automated" }, "transfer")
    ).toThrow();
    expect(() => assertAutomatedWallet(setup)).toThrow(/approval/);
    expect(() => assertAutomatedWallet({})).not.toThrow();
  });
});
