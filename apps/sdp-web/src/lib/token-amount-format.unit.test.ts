import { describe, expect, it } from "vitest";
import {
  formatExactAmount,
  formatListTokenAmount,
  formatReviewTokenAmount,
} from "./token-amount-format";

describe("formatListTokenAmount", () => {
  it("cuts to two places with grouping, never rounding up", () => {
    expect(formatListTokenAmount("159.648567", "en-US", "USDC")).toBe("159.64 USDC");
    expect(formatListTokenAmount("12.357134", "en-US", "shares")).toBe("12.35 shares");
    expect(formatListTokenAmount("1250", "en-US", "USDC")).toBe("1,250.00 USDC");
    expect(formatListTokenAmount("0.999999", "en-US")).toBe("0.99");
  });

  it("reads dust as under a hundredth, never as nothing", () => {
    expect(formatListTokenAmount("0.004", "en-US", "SOL")).toBe("<0.01 SOL");
    expect(formatListTokenAmount("-0.0000001", "de-DE", "SOL")).toBe("-<0,01 SOL");
    expect(formatListTokenAmount("0.000000", "en-US")).toBe("0.00");
    expect(formatListTokenAmount("0.01", "en-US")).toBe("0.01");
    expect(formatListTokenAmount("0", "en-US", "SOL")).toBe("0.00 SOL");
  });

  it("keeps a leading sign and every whole digit", () => {
    expect(formatListTokenAmount("-18.4", "en-US", "SOL")).toBe("-18.40 SOL");
    expect(formatListTokenAmount("+3", "en-US")).toBe("+3.00");
    expect(formatListTokenAmount("123456789012345678901.5", "en-US")).toBe(
      "123,456,789,012,345,678,901.50"
    );
  });

  it("follows the viewer's locale", () => {
    expect(formatListTokenAmount("1234.5678", "de-DE", "USDC")).toBe("1.234,56 USDC");
  });

  it("passes input that is not a decimal through, and marks a missing one", () => {
    expect(formatListTokenAmount("n/a", "en-US", "USDC")).toBe("n/a USDC");
    expect(formatListTokenAmount(undefined, "en-US", "USDC")).toBe("— USDC");
    expect(formatListTokenAmount("", "en-US")).toBe("—");
  });
});

describe("formatReviewTokenAmount", () => {
  it("keeps six significant digits and at least two places, cut not rounded", () => {
    expect(formatReviewTokenAmount("10.009665", "en-US", "USDT")).toBe("10.0096 USDT");
    expect(formatReviewTokenAmount("25000.123456", "en-US")).toBe("25,000.12");
    expect(formatReviewTokenAmount("1234.5", "en-US", "USDC")).toBe("1,234.50 USDC");
    expect(formatReviewTokenAmount("200", "en-US")).toBe("200.00");
  });

  it("tells a quote from its minimum where two places would not", () => {
    expect(formatReviewTokenAmount("0.999999", "en-US")).toBe("0.999999");
    expect(formatReviewTokenAmount("0.994999", "en-US")).toBe("0.994999");
    expect(formatReviewTokenAmount("0.000005001", "en-US")).toBe("0.000005001");
  });

  it("starts with the display figure, keeps a sign and passes text through", () => {
    expect(
      formatReviewTokenAmount("10.009665", "en-US").startsWith(
        formatListTokenAmount("10.009665", "en-US")
      )
    ).toBe(true);
    expect(formatReviewTokenAmount("-1.5", "de-DE")).toBe("-1,50");
    expect(formatReviewTokenAmount("n/a", "en-US", "USDC")).toBe("n/a USDC");
  });
});

describe("an amount in a currency", () => {
  const usd = { currency: "USD" };

  it("sets the sign where the locale does, by the same digit rules", () => {
    expect(formatListTokenAmount("24180.999", "en-US", usd)).toBe("$24,180.99");
    expect(formatListTokenAmount("24180.999", "es", usd)).toBe("24.180,99\u00a0US$");
    expect(formatListTokenAmount("24180.999", "pt", usd)).toBe("US$\u00a024.180,99");
    expect(formatReviewTokenAmount("10.009665", "es", usd)).toBe("10,0096\u00a0US$");
    expect(formatExactAmount("10.009665", "es", usd)).toBe("10,009665\u00a0US$");
  });

  it("leads with dust and a sign, and marks a missing amount alone", () => {
    expect(formatListTokenAmount("0.004", "es", usd)).toBe("<0,01\u00a0US$");
    expect(formatListTokenAmount("-0.004", "en-US", usd)).toBe("-<$0.01");
    expect(formatListTokenAmount(undefined, "es", usd)).toBe("—");
  });
});

describe("formatExactAmount", () => {
  it("keeps every digit of fiat and fees, with at least two places", () => {
    expect(formatExactAmount("12.349", "en-US", "KWD")).toBe("12.349 KWD");
    expect(formatExactAmount("1200", "en-US", "USD")).toBe("1,200.00 USD");
    expect(formatExactAmount("0.000005", "en-US", "SOL")).toBe("0.000005 SOL");
    expect(formatExactAmount("-2.5", "de-DE")).toBe("-2,50");
  });
});
