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
 *
 * An amount in dollars passes `{ currency: "USD" }` as its unit: the same digits, with the sign
 * where the viewer's locale sets it ("$12.34", "12,34 US$"), as Payments writes its totals.
 */

/** What an amount counts in: a ticker or unit set after it, or a currency its locale writes. */
type AmountUnit = string | { readonly currency: string };

const formatters = new Map<string, Intl.NumberFormat>();

/** Every rule cuts and shows at least two places; only the most it shows differs. */
function formatter(
  locale: string | undefined,
  maximumFractionDigits: number,
  unit: AmountUnit | undefined
): Intl.NumberFormat {
  const currency = typeof unit === "object" ? unit.currency : undefined;
  const key = `${locale}|${maximumFractionDigits}|${currency}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.NumberFormat(locale, {
      style: currency === undefined ? "decimal" : "currency",
      currency,
      maximumFractionDigits,
      minimumFractionDigits: 2,
      roundingMode: "trunc",
    });
    formatters.set(key, found);
  }
  return found;
}

/** An amount with its ticker or unit after it. A currency is already written into the amount. */
function withUnit(amount: string, unit: AmountUnit | undefined): string {
  return typeof unit === "string" && unit ? `${amount} ${unit}` : amount;
}

/**
 * `isDecimalString` restated as a type predicate: an unsigned decimal string is exactly what
 * `Intl`'s string overload takes, so it reaches the exact formatter without an `as` cast.
 */
export function isIntlDecimalLiteral(value: string): value is Intl.StringNumericLiteral {
  return isDecimalString(value);
}

/**
 * A token amount as the dashboard writes one: two places, cut not rounded, "<0.01" for dust, and the
 * unit after it. A leading sign is kept. Input that is not a decimal passes through unchanged.
 *
 * @param value - The decimal amount, signed or not.
 * @param locale - The viewer's locale.
 * @param unit - The ticker or unit after the amount, or the currency to write it in, if any.
 * @returns The amount as it reads.
 *
 * @example
 * ```ts
 * formatListTokenAmount("159.648567", "en-US", "USDC"); // "159.64 USDC"
 * formatListTokenAmount("0.004", "en-US", "SOL"); // "<0.01 SOL"
 * formatListTokenAmount("24180", "es", { currency: "USD" }); // "24.180,00 US$"
 * ```
 */
export function formatListTokenAmount(
  value: string | undefined,
  locale: string | undefined,
  unit?: AmountUnit
): string {
  const trimmed = value?.trim() ?? "";
  const sign = /^[-+]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = sign ? trimmed.slice(1) : trimmed;
  if (!isIntlDecimalLiteral(unsigned)) return withUnit(trimmed || "—", unit);
  const [whole = "", fraction = ""] = unsigned.split(".");
  const below = !/[1-9]/.test(whole) && fraction.startsWith("00") && /[1-9]/.test(fraction);
  const amount = formatter(locale, 2, unit).format(below ? "0.01" : unsigned);
  return withUnit(`${sign}${below ? "<" : ""}${amount}`, unit);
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
 * @param unit - The ticker or unit after the amount, or the currency to write it in, if any.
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
  unit?: AmountUnit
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
  const amount = formatter(locale, Math.min(places, 100), unit).format(unsigned);
  return withUnit(`${sign}${amount}`, unit);
}

/**
 * An amount with every digit it has and at least two places, with the unit after it: for fiat,
 * whose currency sets its own places (KWD has three), and for a network fee, far below a
 * hundredth. A leading sign is kept. Input that is not a decimal passes through unchanged.
 *
 * @param value - The decimal amount, signed or not.
 * @param locale - The viewer's locale.
 * @param unit - The code or unit after the amount, or the currency to write it in, if any.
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
  unit?: AmountUnit
): string {
  const trimmed = value?.trim() ?? "";
  const sign = /^[-+]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = sign ? trimmed.slice(1) : trimmed;
  if (!isIntlDecimalLiteral(unsigned)) return formatListTokenAmount(value, locale, unit);
  const places = Math.min(Math.max(2, unsigned.split(".")[1]?.length ?? 0), 100);
  return withUnit(`${sign}${formatter(locale, places, unit).format(unsigned)}`, unit);
}
