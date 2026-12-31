import type { EarnStrategy } from "@sdp/types/earn";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { describe, expect, it } from "vitest";
import { formatCurrencyAmount } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { supportedLocales } from "@/i18n/config";
import type { TranslationValues } from "@/i18n/translate";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import {
  dollarSign,
  earnProviderLabel,
  earnStrategyLiquidityLabel,
  formatAllocationWeight,
  formatCompactUsd,
  formatDurationSeconds,
  formatEarnAmount,
  formatEarnAmounts,
  formatEarnings,
  formatFeeTokenQuantity,
  formatIntentAmount,
  formatReviewAmount,
  formatShareAmount,
  formatTickerAmount,
  formatTokenQuantity,
  formatUsd,
} from "./earn-format";

const USDC_MINT = requiredWellKnownMint("USDC", "mainnet-beta");
const USDY_MINT = requiredWellKnownMint("USDY", "mainnet-beta");
const SOL_MINT = requiredWellKnownMint("SOL", "mainnet-beta");
const t = (key: string) => key.split(".").at(-1) ?? key;

describe("Earn operation amounts", () => {
  it("names shares in the singular only for exactly one", () => {
    expect(formatShareAmount("1", "en-US", t)).toBe("1.00 shareUnitOne");
    expect(formatShareAmount("1.000", "en-US", t)).toBe("1.00 shareUnitOne");
    expect(formatShareAmount("199.9998", "en-US", t)).toBe("199.99 shareUnit");
    expect(formatShareAmount("0.5", "en-US", t)).toBe("0.50 shareUnit");
  });

  it("names each requested amount by what the intent moves", () => {
    const deposit = {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { walletId: "wallet" },
      amount: { mint: USDC_MINT, value: "200" },
    } as const;
    expect(formatIntentAmount(deposit, "en-US", t)).toBe("$200.00 USDC");
    const withdraw = (
      amount: Parameters<typeof formatIntentAmount>[0] extends infer I
        ? I extends { kind: "earn.withdraw"; amount: infer A }
          ? A
          : never
        : never
    ) => formatIntentAmount({ kind: "earn.withdraw", positionId: "p", amount }, "en-US", t);
    expect(withdraw({ kind: "all" })).toBe("allHoldings");
    expect(withdraw({ kind: "shares", value: "50" })).toBe("50.00 shareUnit");
    expect(withdraw({ kind: "token", mint: USDC_MINT, value: "50" })).toBe("$50.00 USDC");
    expect(withdraw({ kind: "intermediate", mint: "wYLDSintermediate", value: "5" })).toBe(
      "5.00 intermediateUnit"
    );
  });

  it("reviews the strategy's own shares as shares and any token by its ticker", () => {
    const review = (mint: string) =>
      formatReviewAmount({ mint, value: "10.009665" }, "ShareMint", "en-US", t);
    expect(review("ShareMint")).toBe("10.0096 shareUnit");
    expect(review(USDC_MINT)).toBe("$10.0096 USDC");
    expect(review(USDY_MINT)).toBe("10.0096 USDY");
  });
});

describe("Earn display formatting", () => {
  it("cuts token and share amounts to two places in the viewer's locale", () => {
    expect(formatTokenQuantity("6.999000", "en-US", "USDC")).toBe("6.99 USDC");
    expect(formatTokenQuantity("0.000000001", "de-DE", "SOL")).toBe("<0,01 SOL");
    expect(formatShareAmount("9007199254740993.999999999", "en-US", t)).toBe(
      "9,007,199,254,740,993.99 shareUnit"
    );
    const tiny = `0.${"0".repeat(100)}1`;
    expect(formatTokenQuantity(tiny, "en-US", "TOKEN")).toBe("<0.01 TOKEN");
  });

  it("renders provider decimals exactly, past the safe-integer boundary", () => {
    expect(formatUsd("9007199254740993.129", "en-US", "exact")).toBe("$9,007,199,254,740,993.129");
    expect(formatUsd("9007199254740993.129", "en-US")).toBe("$9,007,199,254,740,993.12");
  });

  it("renders dollars to the cent, truncating, and never a sub-cent value as nothing", () => {
    expect(formatUsd("1234.5", "en-US")).toBe("$1,234.50");
    expect(formatUsd("1.999", "en-US")).toBe("$1.99");
    expect(formatUsd("0", "en-US")).toBe("$0.00");
    expect(formatUsd("0.004", "en-US")).toBe("<$0.01");
    expect(formatUsd("0.0000001", "de-DE")).toBe("<0,01\u00a0$");
    expect(formatUsd("0.01", "en-US")).toBe("$0.01");
  });

  it("reads a USD stablecoin in dollars and any other token in its own units", () => {
    expect(formatEarnAmount("1250.4212", { mint: USDC_MINT }, "en-US")).toBe("$1,250.42");
    expect(formatEarnAmount("1250.4212", "USD", "en-US")).toBe("$1,250.42");
    expect(formatEarnAmount("1.5", { mint: USDY_MINT }, "en-US")).toBe("1.50 USDY");
    expect(
      formatEarnAmount("1.5", { mint: "NotAWellKnownMint111111111111111111111111" }, "en-US")
    ).toBe("1.50 NotA…1111");
  });

  it("names the stablecoin too where nothing beside the amount does", () => {
    expect(formatTickerAmount({ mint: USDC_MINT, value: "24180" }, "en-US")).toBe(
      "$24,180.00 USDC"
    );
    expect(formatTickerAmount({ mint: USDC_MINT, value: "0.000001" }, "de-DE")).toBe(
      "<0,01\u00a0$ USDC"
    );
    expect(formatTickerAmount({ mint: USDY_MINT, value: "12" }, "en-US")).toBe("12.00 USDY");
  });

  it.each([
    ["display", "$10.00", "10.00 SOL"],
    ["review", "$10.0096", "10.0096 SOL"],
    ["exact", "$10.009665", "10.009665 SOL"],
  ] as const)("cuts an amount to its %s digits, in either unit", (precision, dollars, units) => {
    expect(formatEarnAmount("10.009665", "USD", "en-US", precision)).toBe(dollars);
    expect(formatEarnAmount("10.009665", { mint: SOL_MINT }, "en-US", precision)).toBe(units);
  });

  it("puts a minus before the whole figure, and none before zero", () => {
    expect(formatEarnAmount("-12.345", "USD", "en-US")).toBe("−$12.34");
    expect(formatEarnAmount("-12.345", { mint: SOL_MINT }, "en-US")).toBe("−12.34 SOL");
    expect(formatEarnAmount("-0.00", "USD", "en-US")).toBe("$0.00");
  });

  it("writes totals in several units as one phrase that breaks only between them", () => {
    expect(
      formatEarnAmounts(
        [
          { unit: "USD", value: "3" },
          { unit: { mint: SOL_MINT }, value: "2" },
        ],
        "en-US"
      )
    ).toBe("$3.00, 2.00\u00a0SOL");
    expect(formatEarnAmounts([{ unit: "USD", value: undefined }], "en-US")).toBe("—");
    expect(formatEarnAmounts([], "en-US")).toBe("");
  });

  it("keeps every digit of a network fee", () => {
    expect(formatFeeTokenQuantity({ mint: SOL_MINT, value: "0.000005" }, "en-US")).toBe(
      "0.000005 SOL"
    );
    expect(formatFeeTokenQuantity({ mint: SOL_MINT, value: "0.000000001" }, "de-DE")).toBe(
      "0,000000001 SOL"
    );
    expect(formatFeeTokenQuantity({ mint: SOL_MINT, value: "abc" }, "en-US")).toBe("— SOL");
  });

  it.each(supportedLocales)("writes dollars in %s as Payments does", (locale) => {
    expect(formatUsd("1234567.89", locale)).toBe(formatCurrencyAmount("1234567.89", locale));
    expect(formatUsd("1234567.89", locale)).toContain(dollarSign(locale));
  });

  it("takes the dollar sign from the caller's locale", () => {
    expect(supportedLocales.map(dollarSign)).toEqual(["$", "US$", "$US", "US$", "US$"]);
  });

  it("renders an em dash for missing or malformed values", () => {
    expect(formatEarnAmount(undefined, { mint: USDC_MINT }, "en-US")).toBe("—");
    expect(formatEarnAmount("1e-6", { mint: SOL_MINT }, "en-US")).toBe("— SOL");
    expect(formatUsd("not-a-decimal", "en-US")).toBe("—");
    expect(formatTokenQuantity(undefined, "en-US", "USDC")).toBe("—");
  });

  it("normalizes leading and trailing zeroes", () => {
    expect(formatTokenQuantity("001234.500000", "en-US", "USDC")).toBe("1,234.50 USDC");
    expect(formatTokenQuantity("0.009001", "en-US", "USDC")).toBe("<0.01 USDC");
  });

  it("renders the mainnet-only provider names in both Markets product tables", () => {
    expect(earnProviderLabel("jupiter_lend")).toBe("Jupiter Lend");
    expect(earnProviderLabel("ondo")).toBe("Ondo");
  });

  it("formats provider delays as short human durations", () => {
    expect(formatDurationSeconds(45, "en-US")).toBe("45 seconds");
    expect(formatDurationSeconds(90, "en-US")).toBe("1.5 minutes");
    expect(formatDurationSeconds(7_200, "en-US")).toBe("2 hours");
    expect(formatDurationSeconds(172_800, "en-US")).toBe("2 days");
    expect(formatDurationSeconds(Number.NaN, "en-US")).toBeUndefined();
  });
});

describe("formatCompactUsd", () => {
  it.each([
    ["32000000", "$32M"],
    ["12345678.9", "$12.3M"],
    ["2500000000", "$2.5B"],
    ["98799", "$98.7K"],
    ["999.99", "$999"],
    ["0", "$0"],
  ])("prints %s as %s, truncated to three significant digits", (value, expected) => {
    expect(formatCompactUsd(value, "en-US")).toBe(expected);
  });

  it("shows an unknown or unreadable total as a dash, never zero", () => {
    expect(formatCompactUsd(undefined, "en-US")).toBe("—");
    expect(formatCompactUsd("1e+21", "en-US")).toBe("—");
  });
});

describe("formatAllocationWeight", () => {
  it("shows a live sliver as <0.1% instead of a misleading 0.0%", () => {
    expect(formatAllocationWeight("0.02", "en")).toBe("<0.1%");
    expect(formatAllocationWeight("1e-7", "en")).toBe("<0.1%");
    expect(formatAllocationWeight("0.049", "en")).toBe("<0.1%");
    expect(formatAllocationWeight("0.05", "en")).toBe("0.1%");
    expect(formatAllocationWeight("0", "en")).toBe("0.0%");
  });

  it("reads percent-unit wire values as percents", () => {
    expect(formatAllocationWeight("23.94", "en")).toBe("23.9%");
    expect(formatAllocationWeight("0.0613", "en")).toBe("0.1%");
    expect(formatAllocationWeight("100", "en")).toBe("100.0%");
  });

  it("keeps an unusable weight a placeholder", () => {
    expect(formatAllocationWeight(undefined, "en")).toBe("—");
    expect(formatAllocationWeight("abc", "en")).toBe("—");
  });

  it("formats in the caller's locale", () => {
    // `Intl` separates the number and % sign with a non-breaking space.
    expect(formatAllocationWeight("23.94", "de")).toBe("23,9\u00A0%");
  });
});

describe("formatEarnings", () => {
  it.each([
    ["0", "$0.00", "$0.00"],
    ["-0.00", "$0.00", "$0.00"],
    ["-0.000001", "≈$0.00", "−$0.000001"],
    ["0.009999", "≈$0.00", "+$0.009999"],
    ["-0.01", "−$0.01", "−$0.01"],
    ["0.01", "+$0.01", "+$0.01"],
    ["-12.3456", "−$12.34", "−$12.3456"],
    ["9007199254740993.129", "+$9,007,199,254,740,993.12", "+$9,007,199,254,740,993.129"],
  ])("formats %s for the summary and its exact hint", (value, display, exact) => {
    expect(formatEarnings(value, "USD", "en-US")).toEqual({ display, exact });
  });

  it("follows the viewer's locale, and a token with no dollar value keeps its units", () => {
    expect(formatEarnings("-0.000000001", { mint: USDC_MINT }, "fr")).toEqual({
      display: "≈0,00\u00a0$US",
      exact: "−0,000000001\u00a0$US",
    });
    expect(formatEarnings("0.004", { mint: USDY_MINT }, "en-US")).toEqual({
      display: "≈0.00 USDY",
      exact: "+0.004 USDY",
    });
  });

  it.each([undefined, "", "-abc", "--0.01", "1e-6"])("keeps %s unavailable", (value) => {
    expect(formatEarnings(value, "USD", "en")).toBeUndefined();
  });

  it("has no figure while the holdings share no unit", () => {
    expect(formatEarnings("1", undefined, "en")).toBeUndefined();
  });
});

describe("earnStrategyLiquidityLabel", () => {
  /** The label's key, then the day count it was given. */
  const label = (key: string, values?: TranslationValues) =>
    [key.split(".").at(-1), values?.days].filter((part) => part !== undefined).join(" ");
  const veda = { ...earnStrategyParticipation("veda"), provider: "veda" };

  function liquidityStrategy(overrides: Partial<EarnStrategy> = {}): EarnStrategy {
    return {
      ...earnStrategyParticipation("kamino"),
      ...UNPUBLISHED_EARN_STRATEGY_FACTS,
      id: "earn_strategy_liquidity",
      provider: "kamino",
      providerReference: "LiquidityVault11111111111111111111111111111",
      name: "Liquidity",
      sourceKind: "defi",
      depositMints: [USDC_MINT],
      apyType: "variable",
      liquidityTerm: "delayed",
      status: "active",
      depositSlippage: null,
      withdrawalSlippage: null,
      hostCluster: "mainnet-beta",
      fundable: true,
      feeSponsored: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...overrides,
    };
  }

  it("states a provider's redemption delay as T+N", () => {
    expect(earnStrategyLiquidityLabel(liquidityStrategy({ redemptionDelayDays: 7 }), label)).toBe(
      "delayedDays 7"
    );
    expect(earnStrategyLiquidityLabel(liquidityStrategy({ redemptionDelayDays: 1 }), label)).toBe(
      "delayedDay"
    );
  });

  it("reads a share lock as a lock, never as when a withdrawal pays", () => {
    expect(
      earnStrategyLiquidityLabel(liquidityStrategy({ ...veda, redemptionDelayDays: 7 }), label)
    ).toBe("shareLockDays 7");
    expect(
      earnStrategyLiquidityLabel(liquidityStrategy({ ...veda, redemptionDelayDays: 1 }), label)
    ).toBe("shareLockDay");
    // Without a usable count there is no lock to state, only the term.
    expect(earnStrategyLiquidityLabel(liquidityStrategy(veda), label)).toBe("delayed");
    expect(
      earnStrategyLiquidityLabel(liquidityStrategy({ ...veda, redemptionDelayDays: 1.5 }), label)
    ).toBe("delayed");
    expect(
      earnStrategyLiquidityLabel(liquidityStrategy({ ...veda, liquidityTerm: "instant" }), label)
    ).toBe("instant");
  });
});
