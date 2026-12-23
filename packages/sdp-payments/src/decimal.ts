import {
  AmountError,
  decimalScale,
  formatDecimalAmount,
  isDecimalString,
  parseDecimalAmount,
} from "@sdp/solana/amount";
import {
  addDecimalFixedPoint,
  decimalFixedPoint,
  decimalFixedPointToString,
  divideDecimalFixedPoint,
  multiplyDecimalFixedPoint,
  subtractDecimalFixedPoint,
} from "@solana/fixed-points";
import { isSolanaError, SOLANA_ERROR__FIXED_POINTS__ARITHMETIC_OVERFLOW } from "@solana/kit";
import { badRequest } from "./errors";

/**
 * Bit width for provider-amount fixed points. u64 (the on-chain bound)
 * overflows for large fiat amounts scaled to 9 decimals (~$18.4B), so
 * these helpers use the next power-of-two width; kit range-checks every
 * value against it and throws on overflow.
 */
const DECIMAL_BITS = 128;
const DIVISION_DECIMALS = 9;

/** A result past `DECIMAL_BITS` means the caller's amounts are too large: a bad request, not a fault. */
function withinAmountRange<T>(compute: () => T): T {
  try {
    return compute();
  } catch (cause) {
    if (isSolanaError(cause, SOLANA_ERROR__FIXED_POINTS__ARITHMETIC_OVERFLOW)) {
      throw badRequest("Amount is out of range");
    }
    throw cause;
  }
}

function parseAmount(value: string, decimals: number) {
  const normalized = value.trim();
  if (!isDecimalString(normalized)) {
    throw badRequest("Invalid amount format");
  }
  try {
    return decimalFixedPoint("unsigned", DECIMAL_BITS, decimals)(normalized);
  } catch {
    throw badRequest("Amount is out of range");
  }
}

/**
 * Compares two amount strings exactly at their shared scale. Unbounded bigint
 * rather than a fixed point: a comparison has no width to stay within, and a
 * u64 amount at 20+ fractional digits overflows {@link DECIMAL_BITS}.
 */
export function compareDecimalAmounts(left: string, right: string): number {
  const scale = Math.max(decimalScale(left), decimalScale(right));
  const leftRaw = scaledAmount(left, scale);
  const rightRaw = scaledAmount(right, scale);
  if (leftRaw < rightRaw) return -1;
  if (leftRaw > rightRaw) return 1;
  return 0;
}

function scaledAmount(value: string, scale: number): bigint {
  const normalized = value.trim();
  if (!isDecimalString(normalized)) {
    throw badRequest("Invalid amount format");
  }
  const [whole = "", fraction = ""] = normalized.split(".");
  return BigInt(`${whole || "0"}${fraction.padEnd(scale, "0")}`);
}

export function sumDecimalAmounts(amounts: string[]): string {
  if (amounts.length === 0) {
    return "0";
  }
  const scale = amounts.reduce((max, amount) => Math.max(max, decimalScale(amount)), 0);
  const total = amounts
    .map((amount) => parseAmount(amount, scale))
    .reduce((sum, amount) => withinAmountRange(() => addDecimalFixedPoint(sum, amount)));
  return decimalFixedPointToString(total);
}

/**
 * Adds plain decimal strings that can contain a leading minus. Returns undefined for
 * empty input, an invalid term, or an amount outside the supported decimal range.
 */
export function sumSignedDecimalAmounts(amounts: readonly string[]): string | undefined {
  if (amounts.length === 0) return undefined;
  const scale = amounts.reduce((max, amount) => Math.max(max, decimalScale(amount)), 0);
  let total = 0n;
  try {
    for (const amount of amounts) {
      const negative = amount.startsWith("-");
      const magnitude = negative ? amount.slice(1) : amount;
      if (!isDecimalString(magnitude)) return undefined;
      const units = parseDecimalAmount(magnitude, scale);
      total += negative ? -units : units;
    }
    return formatDecimalAmount(total, scale);
  } catch (error) {
    if (error instanceof AmountError) return undefined;
    throw error;
  }
}

/**
 * Divides two decimal amount strings exactly, rounding half away from zero
 * to 9 fractional digits. Intended for derived figures like exchange rates,
 * where float division would leak artifacts.
 */
export function divideDecimalAmounts(numerator: string, denominator: string): string {
  const num = parseAmount(numerator, Math.max(decimalScale(numerator), DIVISION_DECIMALS));
  const den = parseAmount(denominator, decimalScale(denominator));
  if (den.raw === 0n) {
    throw badRequest("Cannot divide by a zero amount");
  }
  const quotient = divideDecimalFixedPoint(num, den, "round");
  if (quotient.decimals > DIVISION_DECIMALS) {
    return decimalFixedPointToString(quotient, { decimals: DIVISION_DECIMALS, rounding: "round" });
  }
  return decimalFixedPointToString(quotient);
}

/**
 * The part of an amount that `part` of `whole` carries (`amount × part ÷ whole`), exact, then
 * rounded down at the amount's scale. Pass the mint's decimals when the amount
 * omits trailing zeros. Returns undefined for an invalid amount or a zero whole.
 */
export function prorateDecimalAmount(
  amount: string,
  part: string,
  whole: string,
  minimumDecimals?: number
): string | undefined {
  try {
    const scale = Math.max(decimalScale(amount), minimumDecimals ?? 0);
    const ratioScale = Math.max(decimalScale(part), decimalScale(whole));
    const divisor = parseDecimalAmount(whole, ratioScale);
    if (divisor === 0n) return undefined;
    // Unsigned bigints divide toward zero, so the result is rounded down.
    const share =
      (parseDecimalAmount(amount, scale) * parseDecimalAmount(part, ratioScale)) / divisor;
    return formatDecimalAmount(share, scale);
  } catch (error) {
    if (error instanceof AmountError) return undefined;
    throw error;
  }
}

/** Round an unsigned allocation once, half up, when reporting it. */
export function roundDecimalAmount(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0) throw badRequest("Invalid decimals");
  const scale = decimalScale(value);
  if (scale <= decimals) return formatDecimalAmount(parseDecimalAmount(value, scale), scale);
  const divisor = 10n ** BigInt(scale - decimals);
  return formatDecimalAmount((parseDecimalAmount(value, scale) + divisor / 2n) / divisor, decimals);
}

export function addDecimalAmounts(left: string, right: string): string {
  return sumDecimalAmounts([left, right]);
}

/** Exact multiplication for valuing token shares at a provider-reported NAV. */
export function multiplyDecimalAmounts(left: string, right: string): string {
  // The product lands at the left operand's scale and the library refuses
  // an inexact rescale, so the left operand carries the two inputs'
  // combined precision: every product of a d1- and a d2-scale decimal is
  // exact at d1+d2 fractional digits.
  const scaledLeft = parseAmount(left, decimalScale(left) + decimalScale(right));
  const scaledRight = parseAmount(right, decimalScale(right));
  return decimalFixedPointToString(
    withinAmountRange(() => multiplyDecimalFixedPoint(scaledLeft, scaledRight))
  );
}

/**
 * Subtracts `right` from `left` exactly, returning a plain decimal string
 * that carries a leading `-` when the difference is negative. Both inputs
 * are unsigned amount strings, same as every other helper here; the sign
 * appears only on the way out, for derived figures (earnings, deltas) that
 * are legitimately signed.
 */
export function subtractDecimalAmounts(left: string, right: string): string {
  if (compareDecimalAmounts(left, right) >= 0) {
    return unsignedDifference(left, right);
  }
  const difference = unsignedDifference(right, left);
  return difference === "0" ? "0" : `-${difference}`;
}

function unsignedDifference(larger: string, smaller: string): string {
  const scale = Math.max(decimalScale(larger), decimalScale(smaller));
  return decimalFixedPointToString(
    subtractDecimalFixedPoint(parseAmount(larger, scale), parseAmount(smaller, scale))
  );
}

/**
 * Converts a finite JS number to a plain decimal string, expanding the
 * scientific notation String() emits for magnitudes below 1e-6 or at
 * 1e21 and above. Preserves the number's shortest round-trip digits.
 */
export function decimalStringFromNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw badRequest("Amount must be a finite number");
  }
  const text = String(value);
  const match = text.match(/^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i);
  if (!match) {
    return text;
  }
  const [, sign, whole, fraction = "", exponentText] = match;
  const digits = `${whole}${fraction}`;
  const pointIndex = whole.length + Number(exponentText);
  if (pointIndex <= 0) {
    return `${sign}0.${"0".repeat(-pointIndex)}${digits}`;
  }
  if (pointIndex >= digits.length) {
    return `${sign}${digits}${"0".repeat(pointIndex - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
}

export function getUtcDayWindow(now: Date): { start: string; end: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return {
    start: start.toISOString(),
    end: end.toISOString(),
  };
}
