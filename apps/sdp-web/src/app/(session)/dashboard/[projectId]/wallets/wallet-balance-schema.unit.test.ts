import { describe, expect, it } from "vitest";
import { DEVNET_USDC_BALANCE } from "@/test/wallets";
import { walletBalancesFromResponseSchema } from "./wallet-balance-schema";

describe("walletBalancesFromResponseSchema", () => {
  it("decodes the API's answer to the wallet's balances", () => {
    const body = { data: { walletBalances: { balances: [DEVNET_USDC_BALANCE] } } };

    expect(walletBalancesFromResponseSchema.parse(body)).toEqual([DEVNET_USDC_BALANCE]);
  });

  it.each<[string, Record<string, unknown>]>([
    [
      "a balance that breaks the schema",
      { data: { walletBalances: { balances: [{ ...DEVNET_USDC_BALANCE, decimals: "6" }] } } },
    ],
    ["balances outside the wallet's balances", { data: { balances: [DEVNET_USDC_BALANCE] } }],
  ])("rejects an answer with %s", (_case, body) => {
    expect(walletBalancesFromResponseSchema.safeParse(body).success).toBe(false);
  });
});
