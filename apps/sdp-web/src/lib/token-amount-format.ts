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
 * Lists use two places (`formatListTokenAmount`). Earn uses the shared
 * `formatUnsignedDecimal` with the full precision of each token amount.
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
  const [whole = "", fraction = ""] = unsigned.split(".");
  const below = !/[1-9]/.test(whole) && fraction.startsWith("00") && /[1-9]/.test(fraction);
  const amount = formatter(locale, 2, 2, "trunc").format(below ? "0.01" : unsigned);
  const shown = `${sign}${below ? "<" : ""}${amount}`;
  return unit ? `${shown} ${unit}` : shown;
}
