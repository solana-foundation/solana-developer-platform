import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { payoutSwapColumnsSchema } from "./earn-wallet-transactions.repository";

const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;

describe("payoutSwapColumnsSchema", () => {
  it("reads text, NULL and a column a pre-migration row lacks", () => {
    expect(
      payoutSwapColumnsSchema.parse({
        payout_swap_mint: USDT,
        payout_swap_input: null,
      })
    ).toEqual({
      payout_swap_mint: USDT,
      payout_swap_input: null,
      payout_swap_settled: null,
    });
  });

  it("fails a malformed value instead of reading it as no swap", () => {
    expect(() => payoutSwapColumnsSchema.parse({ payout_swap_input: 1_000_000 })).toThrow();
  });
});
