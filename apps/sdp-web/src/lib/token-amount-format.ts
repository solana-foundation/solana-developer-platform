import { isDecimalString } from "@sdp/solana/amount";

/**
 * How the dashboard writes a token amount, lifted from Earn so every surface reads the same.
 *
 * Amounts arrive as decimal strings and never pass through a JavaScript `number`:
 * `Intl.NumberFormat` formats the string overload exactly (ES2023). Digits past the shown
 * precision are cut, never rounded up, so a balance never reads as more than it is. An amount
 * above zero but under the smallest shown digit reads "<0.01" rather than "0.00", so a real
 * balance never reads as nothing.
 *
 * Two rules, one for each context, shared by every page:
 *
 * - Display (lists, holdings, balances, activity, summaries, hints, toasts): two places through
 *   `formatListTokenAmount`.
 * - Review (a screen where someone approves moving money, before they press the button): up to six
 *   significant digits and at least two places through `formatReviewTokenAmount`, so a quote and
 *   its minimum never read alike. Both cut, so the display figure always begins the review figure
 *   ("10.00" and "10.0096").
 *
 * Fiat (whose currency sets its places), exchange rates, network fees (SOL rent and transaction
 * fees, far below a hundredth) and an amount someone must send exactly keep every digit
 * (`formatExactAmount`).
 */

const formatters = new Map<string, Intl.NumberFormat>();

function formatter(
  locale: string | undefined,
  maximumFractionDigits: number,
  minimumFractionDigits: number,
  roundingMode: Intl.NumberFormatOptions["roundingMode"]
): Intl.NumberFormat {
  const key = `${locale}|${maximumFractionDigits}|${minimumFractionDigits}|${roundingMode}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.NumberFormat(locale, {
      maximumFractionDigits,
      minimumFractionDigits,
      roundingMode,
    });
    formatters.set(key, found);
  }
  return found;
}

/**
 * `isDecimalString` restated as a type predicate: an unsigned decimal string is exactly what
 * `Intl`'s string overload takes, so it reaches the exact formatter without an `as` cast.
 */
export function isIntlDecimalLiteral(value: string): value is Intl.StringNumericLiteral {
  return isDecimalString(value);
}

/**
 * An unsigned decimal string with the locale's grouping, cut to `maximumFractionDigits`.
 *
 * @returns The formatted amount, or undefined when `value` is not an unsigned decimal.
 */
export function formatUnsignedDecimal(
  value: string,
  locale: string | undefined,
  maximumFractionDigits: number,
  minimumFractionDigits: number,
  roundingMode: Intl.NumberFormatOptions["roundingMode"] = "trunc"
): string | undefined {
  if (!isIntlDecimalLiteral(value)) return undefined;
  return formatter(locale, maximumFractionDigits, minimumFractionDigits, roundingMode).format(
    value
  );
}

/**
 * A token amount as the dashboard writes one: two places, cut not rounded, "<0.01" for dust, and the
 * unit after it. A leading sign is kept. Input that is not a decimal passes through unchanged.
 *
 * @param value - The decimal amount, signed or not.
 * @param locale - The viewer's locale.
 * @param unit - The ticker or unit after the amount, if any.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatListTokenAmount("159.648567", "en-US", "USDC"); // "159.64 USDC"
 * formatListTokenAmount("0.004", "en-US", "SOL"); // "<0.01 SOL"
 * ```
 */
export function formatListTokenAmount(
  value: string | undefined,
  locale: string | undefined,
  unit?: string
): string {
  const trimmed = value?.trim() ?? "";
  const sign = /^[-+]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = sign ? trimmed.slice(1) : trimmed;
  if (!isIntlDecimalLiteral(unsigned)) {
    if (trimmed === "") return unit ? `— ${unit}` : "—";
    return unit ? `${trimmed} ${unit}` : trimmed;
  }
  const [whole = "", fraction = ""] = unsigned.split(".");
  const below = !/[1-9]/.test(whole) && fraction.startsWith("00") && /[1-9]/.test(fraction);
  const amount = formatter(locale, 2, 2, "trunc").format(below ? "0.01" : unsigned);
  const shown = `${sign}${below ? "<" : ""}${amount}`;
  return unit ? `${shown} ${unit}` : shown;
}

/** Significant digits a review shows. */
const REVIEW_SIGNIFICANT_DIGITS = 6;

/**
 * A token amount as a review screen writes one: up to six significant digits, at least two
 * places, cut not rounded, with the unit after it. A leading sign is kept. Input that is not a
 * decimal passes through unchanged.
 *
 * @param value - The decimal amount, signed or not.
 * @param locale - The viewer's locale.
 * @param unit - The ticker or unit after the amount, if any.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatReviewTokenAmount("10.009665", "en-US", "USDT"); // "10.0096 USDT"
 * formatReviewTokenAmount("0.994999", "en-US", "USDC"); // "0.994999 USDC"
 * formatReviewTokenAmount("25000.123456", "en-US"); // "25,000.12"
 * ```
 */
export function formatReviewTokenAmount(
  value: string | undefined,
  locale: string | undefined,
  unit?: string
): string {
  const trimmed = value?.trim() ?? "";
  const sign = /^[-+]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = sign ? trimmed.slice(1) : trimmed;
  if (!isIntlDecimalLiteral(unsigned)) return formatListTokenAmount(value, locale, unit);
  const [whole = "", fraction = ""] = unsigned.split(".");
  const wholeDigits = whole.replace(/^0+/, "").length;
  const leadingZeros = wholeDigits > 0 ? 0 : (fraction.match(/^0*/)?.[0].length ?? 0);
  const places =
    wholeDigits > 0
      ? Math.max(2, REVIEW_SIGNIFICANT_DIGITS - wholeDigits)
      : leadingZeros + REVIEW_SIGNIFICANT_DIGITS;
  const amount = formatter(locale, Math.min(places, 100), 2, "trunc").format(unsigned);
  const shown = `${sign}${amount}`;
  return unit ? `${shown} ${unit}` : shown;
}

/**
 * An amount with every digit it has and at least two places, with the unit after it: for fiat,
 * whose currency sets its own places (KWD has three), and for a network fee, far below a
 * hundredth. A leading sign is kept. Input that is not a decimal passes through unchanged.
 *
 * @param value - The decimal amount, signed or not.
 * @param locale - The viewer's locale.
 * @param unit - The currency or unit after the amount, if any.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatExactAmount("12.349", "en-US", "KWD"); // "12.349 KWD"
 * formatExactAmount("1200", "en-US", "USD"); // "1,200.00 USD"
 * ```
 */
export function formatExactAmount(
  value: string | undefined,
  locale: string | undefined,
  unit?: string
): string {
  const trimmed = value?.trim() ?? "";
  const sign = /^[-+]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = sign ? trimmed.slice(1) : trimmed;
  if (!isIntlDecimalLiteral(unsigned)) return formatListTokenAmount(value, locale, unit);
  const places = Math.min(Math.max(2, unsigned.split(".")[1]?.length ?? 0), 100);
  const shown = `${sign}${formatter(locale, places, 2, "trunc").format(unsigned)}`;
  return unit ? `${shown} ${unit}` : shown;
}
