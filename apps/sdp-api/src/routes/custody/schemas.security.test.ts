import { describe, expect, it } from "vitest";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { initializeSigningSchema } from "./schemas";

const SETUP_REQUEST = { provider: "local", walletLabel: "Treasury" } as const;

describe("custody setup request", () => {
  it.each([
    ["apiBaseUrl", "https://untrusted.example"],
    ["walletAddress", TEST_SOLANA_ADDRESSES.wallet1],
    ["walletId", "wallet_from_another_tenant"],
    ["privateKeyId", "key_from_another_tenant"],
    ["signingKeyId", "key_from_another_tenant"],
    ["network", "solana"],
  ])("refuses a client-chosen %s", (field, value) => {
    expect(initializeSigningSchema.safeParse(SETUP_REQUEST).success).toBe(true);
    expect(initializeSigningSchema.safeParse({ ...SETUP_REQUEST, [field]: value }).success).toBe(
      false
    );
  });
});
