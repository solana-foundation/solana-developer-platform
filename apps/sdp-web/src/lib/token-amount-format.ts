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
 * A list (balances, holdings, activity rows) shows two places (`formatListTokenAmount`); a
 * position's detail shows six (Earn's `formatPositionAmount`).
 */

/** The fraction digits a token amount shows. */
export type TokenAmountPrecision = 2 | 6;

const SMALLEST_SHOWN = { 2: "0.01", 6: "0.000001" } as const satisfies Record<
  TokenAmountPrecision,
  string
>;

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

/** Above zero but under the smallest digit `precision` shows: what truncation prints as zero. */
function isBelowShown(value: string, precision: TokenAmountPrecision): boolean {
  const [whole = "", fraction = ""] = value.split(".");
  if (/[1-9]/.test(whole) || /[1-9]/.test(fraction.slice(0, precision))) return false;
  return /[1-9]/.test(fraction.slice(precision));
}

/**
 * An unsigned token amount at `precision` places, at least two, with its unit after it.
 *
 * @param value - The unsigned decimal amount.
 * @param locale - The viewer's locale.
 * @param unit - The ticker or unit after the amount, if any.
 * @param precision - The most fraction digits shown.
 * @returns The amount as it reads, or "—" when `value` is not an unsigned decimal.
 */
export function formatTokenAmountAt(
  value: string | undefined,
  locale: string | undefined,
  unit: string | undefined,
  precision: TokenAmountPrecision
): string {
  if (value === undefined || !isIntlDecimalLiteral(value)) return "—";
  const below = isBelowShown(value, precision);
  const amount = formatUnsignedDecimal(
    below ? SMALLEST_SHOWN[precision] : value,
    locale,
    precision,
    2
  );
  if (amount === undefined) return "—";
  const shown = below ? `<${amount}` : amount;
  return unit ? `${shown} ${unit}` : shown;
}

/**
 * A token amount as a list writes one: two places, cut not rounded, "<0.01" for dust, and the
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
  return `${sign}${formatTokenAmountAt(unsigned, locale, unit, 2)}`;
}
