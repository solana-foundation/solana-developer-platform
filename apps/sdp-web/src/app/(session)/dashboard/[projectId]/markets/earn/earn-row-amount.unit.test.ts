import { describe, expect, it } from "vitest";
import { translateEnglish } from "@/test/i18n";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { earnAmountLabel, earnRowAmount } from "./earn-row-amount";
import type { EarnUnit } from "./earn-unit";

const USDC = { mint: requiredWellKnownMint("USDC", "mainnet-beta") };
const USDG = { mint: requiredWellKnownMint("USDG", "mainnet-beta") };
const USDY = { mint: requiredWellKnownMint("USDY", "mainnet-beta") };

/** An amount on a row whose mark shows USDC. */
function rowAmount(
  value: string | undefined,
  unit: EarnUnit | undefined,
  options?: Parameters<typeof earnRowAmount>[3]
) {
  const context = { markMint: USDC.mint, locale: "en-US", t: translateEnglish };
  return earnRowAmount(value, unit, context, options);
}

describe("earnRowAmount", () => {
  it("lets dollars stand alone beside their token's mark, and says the token aloud", () => {
    expect(rowAmount("12.5", USDC)).toEqual({ figure: "$12.50", spokenNote: "USDC" });
  });

  it.each([
    ["en", ["−$1,234.50"]],
    ["es", ["−1234,50", "US$"]],
    ["fr", ["−1\u202f234,50", "$US"]],
    ["pt", ["−US$", "1.234,50"]],
    ["vi", ["−1.234,50", "US$"]],
  ])("lets dollars in %s wrap only at a sign set apart from the digits", (locale, parts) => {
    const context = { markMint: USDC.mint, locale, t: translateEnglish };
    expect(earnRowAmount("1234.5", USDC, context, { sign: "−" }).figure.split(" ")).toEqual(parts);
  });

  it("names the token under the dollars where the mark draws another", () => {
    expect(rowAmount("12.5", USDG)).toEqual({ figure: "$12.50", note: "USDG" });
  });

  it("names no token for a total across several stablecoins", () => {
    expect(rowAmount("12.5", "USD")).toEqual({ figure: "$12.50" });
  });

  it("keeps a token with no dollar value in its own units, and says why", () => {
    expect(rowAmount("12.5", USDY)).toEqual({
      figure: "12.50 USDY",
      note: "No\u00a0USD\u00a0price",
    });
  });

  it("puts a proven movement's sign before the figure and how sure it is after the token", () => {
    expect(rowAmount("12.5", USDC, { sign: "+" }).figure).toBe("+$12.50");
    expect(rowAmount("12.5", USDC, { certainty: "Estimate" }).note).toBe("Estimate");
    expect(rowAmount("12.5", USDG, { certainty: "Estimate" }).note).toBe("USDG\u00a0· Estimate");
  });

  it.each([
    ["an amount that didn't read", undefined, USDC],
    ["holdings that share no unit", "12.5", undefined],
  ])("shows a dash alone for %s", (_case, value, unit) => {
    expect(rowAmount(value, unit, { certainty: "Estimate", sign: "+" })).toEqual({ figure: "—" });
  });
});

describe("earnAmountLabel", () => {
  it.each([
    ["the token its mark draws", rowAmount("12.5", USDC), "$12.50 USDC"],
    ["how sure it is", rowAmount("12.5", USDC, { certainty: "Estimate" }), "$12.50 USDC, Estimate"],
    ["the token under it", rowAmount("12.5", USDG), "$12.50, USDG"],
    ["a dash", rowAmount(undefined, USDC), "—"],
  ])("speaks the figure with %s", (_case, amount, label) => {
    expect(earnAmountLabel(amount)).toBe(label);
  });
});
