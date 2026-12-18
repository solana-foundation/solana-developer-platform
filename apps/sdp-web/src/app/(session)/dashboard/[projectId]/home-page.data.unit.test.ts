import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import type { UnifiedTransactionsSummaryResponse } from "@sdp/types/unified-transactions";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { activityTokenNames, priceTodaysVolume, todaysVolumeFromSummary } from "./home-page.data";

describe("today's volume", () => {
  const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

  function summary(
    totals: Record<string, string>,
    extra: Partial<UnifiedTransactionsSummaryResponse> = {}
  ): UnifiedTransactionsSummaryResponse {
    const rows = Object.entries(totals).map(([token, amount]) => ({
      token,
      amount,
      transactionCount: 1,
    }));
    return {
      totals: rows,
      transactionCount: rows.length,
      withoutAmountCount: 0,
      depositSync: { status: "current", syncedAt: "2026-10-23T11:59:00.000Z" },
      ...extra,
    };
  }

  function held(mint: string, usdPrice?: number): CustodyWalletTokenBalance {
    return { token: "T", mint, amount: "1", uiAmount: "1", decimals: 6, usdPrice };
  }

  it("keeps the ledger's exact per-mint totals, since SOL and USDC do not add", () => {
    expect(todaysVolumeFromSummary(summary({ [SOL_MINT]: "0.3", [USDC_MINT]: "15" }))).toEqual({
      transferCount: 2,
      amountByMint: { [SOL_MINT]: "0.3", [USDC_MINT]: "15" },
      complete: true,
      coversDay: true,
    });
  });

  it("is incomplete when a counted payment had no disclosed amount", () => {
    const volume = todaysVolumeFromSummary(
      summary({ [USDC_MINT]: "10" }, { transactionCount: 2, withoutAmountCount: 1 })
    );

    expect(volume).toMatchObject({ transferCount: 2, complete: false });
    expect(priceTodaysVolume(volume, [])).toEqual({ kind: "count", count: 2, provisional: false });
  });

  it("is a floor while deposits are still being read", () => {
    const updating = { depositSync: { status: "updating" as const, syncedAt: null } };

    expect(
      priceTodaysVolume(todaysVolumeFromSummary(summary({ [USDC_MINT]: "20" }, updating)), [])
    ).toEqual({ kind: "usd", usd: 20, provisional: true });
    // Nothing recorded yet is no figure: a deposit may still land in today.
    expect(priceTodaysVolume(todaysVolumeFromSummary(summary({}, updating)), [])).toEqual({
      kind: "unknown",
    });
  });

  it("covers the day when the summary could not include deposits", () => {
    const { depositSync: _, ...withoutDeposits } = summary({ [USDC_MINT]: "1" });

    expect(todaysVolumeFromSummary(withoutDeposits).coversDay).toBe(true);
  });

  it("prices each mint with the market price its balance row carried", () => {
    const volume = todaysVolumeFromSummary(summary({ [SOL_MINT]: "2", [USDC_MINT]: "10" }));

    // SOL at the API's $150, USDC at a dollar as a well-known stablecoin.
    expect(priceTodaysVolume(volume, [held(SOL_MINT, 150)])).toEqual({
      kind: "usd",
      usd: 310,
      provisional: false,
    });
  });

  it("reads as a count when a token moved today has no price, rather than adding SOL to dollars", () => {
    const volume = todaysVolumeFromSummary(summary({ [SOL_MINT]: "2", [USDC_MINT]: "10" }));

    expect(priceTodaysVolume(volume, [held(SOL_MINT)])).toEqual({
      kind: "count",
      count: 2,
      provisional: false,
    });
  });

  it("is a measured $0.00 on a day without payments", () => {
    expect(priceTodaysVolume(todaysVolumeFromSummary(summary({})), [])).toEqual({
      kind: "usd",
      usd: 0,
      provisional: false,
    });
  });
});

describe("activityTokenNames", () => {
  const balance = (mint: string, token: string): CustodyWalletTokenBalance => ({
    mint,
    token,
    amount: "1",
    uiAmount: "1",
    decimals: 0,
  });

  it("names held tokens and Earn receipt tokens, with issued symbols winning", () => {
    const names = activityTokenNames(
      { MINT_ISSUED: { id: "tok_1", mintAddress: "MINT_ISSUED", symbol: "ISS", imageUrl: null } },
      [
        balance("MINT_HELD", "HELD"),
        balance("MINT_ISSUED", "WRONG"),
        balance("MINT_RAW", "MINT_RAW"),
      ],
      new Map([["MINT_RECEIPT", "Steady USDC"]])
    );

    expect(names.MINT_HELD?.symbol).toBe("HELD");
    expect(names.MINT_RECEIPT?.symbol).toBe("Steady USDC");
    expect(names.MINT_ISSUED?.symbol).toBe("ISS");
    expect(names.MINT_RAW).toBeUndefined();
  });
});
