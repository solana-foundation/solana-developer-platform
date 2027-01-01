import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AmountError,
  acceptTokenAmount,
  addDecimalAmounts,
  compareDecimalAmounts,
  formatDecimalAmount,
  parseDecimalAmount,
  parseTokenAmount,
  scaleDecimalAmountByBps,
  TokenAmountError,
  tokenAmountRefusalMessage,
  toMosaicAmount,
  toNumberAmount,
} from "./amount";

describe("tokenAmountRefusalMessage", () => {
  it("names the field for invalid input", () => {
    assert.equal(tokenAmountRefusalMessage("amount", "invalid", 6), "Amount must be a number.");
  });

  it("uses the actual precision and a readable field name", () => {
    assert.equal(tokenAmountRefusalMessage("amount", "too_precise", 0), "Enter a whole number.");
    assert.equal(
      tokenAmountRefusalMessage("amount", "too_precise", 1),
      "Use up to 1 decimal place."
    );
    assert.equal(
      tokenAmountRefusalMessage("shares", "too_precise", 9),
      "Use up to 9 decimal places."
    );
    assert.equal(
      tokenAmountRefusalMessage("minAmountOut", "not_positive", 6),
      "Minimum payout must be greater than zero."
    );
    assert.equal(
      tokenAmountRefusalMessage("shares", "out_of_range", 6),
      "Share amount exceeds the supported limit."
    );
  });
});

describe("toNumberAmount", () => {
  it("converts exactly representable amounts", () => {
    assert.equal(toNumberAmount("0.15"), 0.15);
    assert.equal(toNumberAmount("1234567.12345678"), 1234567.12345678);
    assert.equal(toNumberAmount("0.0000001"), 0.0000001);
  });

  it("throws when the float cannot represent the decimal", () => {
    assert.throws(() => toNumberAmount("12345678901234567.8"), AmountError);
    assert.throws(() => toNumberAmount("0.12345678901234567891"), AmountError);
  });

  it("rejects non-decimal input", () => {
    assert.throws(() => toNumberAmount("1e-7"), AmountError);
    assert.throws(() => toNumberAmount(""), AmountError);
  });
});

describe("toMosaicAmount", () => {
  it("survives amounts whose float form uses scientific notation", () => {
    assert.equal(toMosaicAmount("0.0000001", 9), 0.0000001);
  });

  it("accepts base units up to the largest exact integer, and refuses beyond it", () => {
    const largestExact = BigInt(Number.MAX_SAFE_INTEGER);
    assert.equal(toMosaicAmount(largestExact.toString(), 0), Number.MAX_SAFE_INTEGER);
    assert.throws(
      () => toMosaicAmount((largestExact + 1n).toString(), 0),
      (error: unknown) => error instanceof AmountError && /too large for Mosaic/.test(String(error))
    );
  });
});

describe("kit-backed amount helpers", () => {
  it("formats trailing zeros as trimmed", () => {
    assert.equal(formatDecimalAmount(1500000n, 6), "1.5");
    assert.equal(formatDecimalAmount("1500000", 6), "1.5");
  });

  it("drops the decimal point for whole numbers", () => {
    assert.equal(formatDecimalAmount(2000000n, 6), "2");
  });

  it("formats negative bigints with a leading minus", () => {
    assert.equal(formatDecimalAmount(-1500000n, 6), "-1.5");
    assert.equal(formatDecimalAmount(-2000000n, 6), "-2");
  });

  it("formats an empty string as zero", () => {
    assert.equal(formatDecimalAmount("", 6), "0");
  });

  it("passes through base units when decimals is zero", () => {
    assert.equal(formatDecimalAmount(42n, 0), "42");
    assert.equal(formatDecimalAmount(-7n, 0), "-7");
  });

  it("round-trips a value just above 2^53 exactly", () => {
    const value = "9007199254740993.5";
    const baseUnits = parseDecimalAmount(value, 1);
    assert.equal(baseUnits, 90071992547409935n);
    const formatted = formatDecimalAmount(baseUnits, 1);
    assert.equal(formatted, value);
    assert.equal(parseDecimalAmount(formatted, 1), baseUnits);
  });

  it("parses base units at the target scale", () => {
    assert.equal(parseDecimalAmount("10.5", 6), 10500000n);
  });

  it("parses leading zeros", () => {
    assert.equal(parseDecimalAmount("007.10", 2), 710n);
  });

  it("rejects malformed strings with the exact error message", () => {
    assert.throws(
      () => parseDecimalAmount("1e-7", 6),
      (error: unknown) => error instanceof AmountError && error.message === "Invalid decimal amount"
    );
  });

  it("rejects invalid decimals configuration with the exact error message", () => {
    assert.throws(
      () => parseDecimalAmount("1.5", 1.5),
      (error: unknown) =>
        error instanceof AmountError && error.message === "Invalid decimals configuration"
    );
    assert.throws(
      () => parseDecimalAmount("1.5", -1),
      (error: unknown) =>
        error instanceof AmountError && error.message === "Invalid decimals configuration"
    );
    assert.throws(
      () => formatDecimalAmount(1n, -1),
      (error: unknown) =>
        error instanceof AmountError && error.message === "Invalid decimals configuration"
    );
  });

  it("rejects excess precision with the exact error message", () => {
    assert.throws(
      () => parseDecimalAmount("1.5", 0),
      (error: unknown) =>
        error instanceof AmountError && error.message === "Amount has too many decimal places"
    );
  });

  it("throws Amount is out of range beyond 256 bits", () => {
    const absurd = `1${"0".repeat(78)}`;
    assert.throws(
      () => parseDecimalAmount(absurd, 0),
      (error: unknown) => error instanceof AmountError && error.message === "Amount is out of range"
    );
  });

  it("compares amounts across unequal scales", () => {
    assert.equal(compareDecimalAmounts("1.5", "1.50"), 0);
    assert.equal(compareDecimalAmounts("0.1", "0.09"), 1);
    assert.equal(compareDecimalAmounts("0.09", "0.1"), -1);
  });

  it("adds amounts exactly across unequal scales", () => {
    assert.equal(addDecimalAmounts("1.5", "2.25"), "3.75");
    assert.equal(addDecimalAmounts("0", "100000"), "100000");
    assert.equal(addDecimalAmounts("99999.999999", "0.000001"), "100000");
    assert.equal(addDecimalAmounts("0.1", "0.2"), "0.3");
  });

  it("rejects an invalid addend", () => {
    assert.throws(() => addDecimalAmounts("1.0", "abc"), AmountError);
  });

  it("scales by basis points, truncating to the amount's own scale", () => {
    assert.equal(scaleDecimalAmountByBps("50000000", 1000), "5000000");
    assert.equal(scaleDecimalAmountByBps("1234.56", 10000), "1234.56");
    assert.equal(scaleDecimalAmountByBps("100", 0), "0");
    // 0.15 * 33.33% = 0.049995, truncated at two decimals, never rounded up.
    assert.equal(scaleDecimalAmountByBps("0.15", 3333), "0.04");
    assert.equal(scaleDecimalAmountByBps("7", 5000), "3");
  });

  it("rejects an invalid scale input", () => {
    assert.throws(() => scaleDecimalAmountByBps("abc", 1000), AmountError);
    assert.throws(() => scaleDecimalAmountByBps("10", -1), AmountError);
    assert.throws(() => scaleDecimalAmountByBps("10", 1.5), AmountError);
  });

  it("compares high-scale inputs that kit's assertValidDecimals must accept", () => {
    const tinyHighScale = `0.${"0".repeat(299)}1`;
    assert.equal(compareDecimalAmounts(tinyHighScale, "0"), 1);
    assert.equal(compareDecimalAmounts(tinyHighScale, tinyHighScale), 0);
  });

  it("throws Amount is out of range for compare inputs beyond 256 bits", () => {
    const hugeFraction = `0.${"1".repeat(300)}`;
    assert.throws(
      () => compareDecimalAmounts(hugeFraction, "0.1"),
      (error: unknown) => error instanceof AmountError && error.message === "Amount is out of range"
    );
  });
});

describe("parseTokenAmount", () => {
  it("accepts the full u64 range without floating-point conversion", () => {
    assert.equal(parseTokenAmount("9007199254.740993", 6), 9007199254740993n);
    assert.equal(parseTokenAmount("18446744073709.551615", 6), 18446744073709551615n);
  });
  it("rejects excess precision and u64 overflow", () => {
    assert.throws(() => parseTokenAmount("1.0000001", 6), AmountError);
    assert.throws(() => parseTokenAmount("18446744073709.551616", 6), AmountError);
  });
});

describe("acceptTokenAmount", () => {
  const refusal = (value: string, decimals: number, reason: string, positive = false) =>
    assert.throws(
      () => acceptTokenAmount(value, decimals, { positive }),
      (error) => error instanceof TokenAmountError && error.reason === reason
    );

  it("returns the base units and the canonical form the instruction encodes", () => {
    assert.deepEqual(acceptTokenAmount(" 1.500 ", 6), { baseUnits: 1_500_000n, canonical: "1.5" });
    assert.deepEqual(acceptTokenAmount("0", 6), { baseUnits: 0n, canonical: "0" });
  });

  it("judges scale by value, not spelling", () => {
    assert.deepEqual(acceptTokenAmount("1.5000000", 6), {
      baseUnits: 1_500_000n,
      canonical: "1.5",
    });
    refusal("1.0000001", 6, "too_precise");
  });

  it("refuses anything but digits and one dot", () => {
    for (const value of ["", " ", ".", "-1", "+1", "1e3", "1,000", "1.2.3", "Infinity", "0x10"]) {
      refusal(value, 6, "invalid");
    }
  });

  it("refuses what a u64 cannot encode, however large", () => {
    assert.equal(acceptTokenAmount("18446744073709.551615", 6).baseUnits, (1n << 64n) - 1n);
    refusal("18446744073709.551616", 6, "out_of_range");
    refusal("9".repeat(80), 6, "out_of_range");
  });

  it("refuses zero only when asked to", () => {
    assert.deepEqual(acceptTokenAmount(".0", 6), { baseUnits: 0n, canonical: "0" });
    refusal(".0", 6, "not_positive", true);
    refusal("0.000", 6, "not_positive", true);
    assert.equal(acceptTokenAmount("0.000001", 6, { positive: true }).baseUnits, 1n);
  });

  it("treats an unusable decimals count as a configuration error, not a refusal", () => {
    assert.throws(
      () => acceptTokenAmount("1", -1),
      (error) => error instanceof AmountError && !(error instanceof TokenAmountError)
    );
  });
});
