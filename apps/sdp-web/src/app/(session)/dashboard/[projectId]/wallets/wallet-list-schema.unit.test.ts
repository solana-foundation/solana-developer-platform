import { describe, expect, it } from "vitest";
import { syntheticWalletAddress } from "@/test/wallets";
import { walletListResponseSchema } from "./wallet-list-schema";

/** A wallet as `/v1/wallets` answers it, with fields the list does not read. */
const API_WALLET = {
  id: "wallet_record",
  custodyConfigId: "config_test",
  createdAt: "2026-07-18T00:00:00.000Z",
  balances: [],
  walletId: "wallet_one",
  publicKey: syntheticWalletAddress(1),
  label: "Fast wallet",
  provider: "privy",
  purpose: "transfer",
  status: "inactive",
  isRuntimeExecutionAllowed: false,
};

const { publicKey: _publicKey, ...WITHOUT_PUBLIC_KEY } = API_WALLET;

function listing(wallet: Record<string, unknown>) {
  return { data: { wallets: [wallet] } };
}

describe("walletListResponseSchema", () => {
  it("keeps exactly the fields the list reads", () => {
    expect(walletListResponseSchema.parse(listing(API_WALLET)).data.wallets).toEqual([
      {
        walletId: "wallet_one",
        publicKey: syntheticWalletAddress(1),
        label: "Fast wallet",
        provider: "privy",
        purpose: "transfer",
        status: "inactive",
        isRuntimeExecutionAllowed: false,
      },
    ]);
  });

  it.each([
    ["no public key", WITHOUT_PUBLIC_KEY],
    ["a status outside the wallet statuses", { ...API_WALLET, status: "archived" }],
  ])("rejects a listed wallet with %s", (_case, wallet) => {
    expect(walletListResponseSchema.safeParse(listing(wallet)).success).toBe(false);
  });
});
