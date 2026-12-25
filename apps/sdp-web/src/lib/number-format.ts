/*
 * Locale-aware number formatting. Formatters are cached: some figures are re-formatted on every
 * animation frame.
 */

const formatters = new Map<string, Intl.NumberFormat>();

type Style = "decimal" | "percent" | "currency";

function formatter(
  locale: string,
  style: Style,
  fractionDigits: number,
  notation: "standard" | "compact" = "standard"
) {
  const key = `${locale}|${style}|${fractionDigits}|${notation}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.NumberFormat(locale, {
      style,
      notation,
      currency: "USD",
      currencyDisplay: "narrowSymbol",
      // The short form drops its zeros: $250K beside $4.2M.
      minimumFractionDigits: notation === "compact" ? 0 : fractionDigits,
      maximumFractionDigits: fractionDigits,
    });
    formatters.set(key, found);
  }
  return found;
}

/** `value` with exactly `fractionDigits` decimals and the locale's grouping. */
export function formatNumber(locale: string, value: number, fractionDigits = 0): string {
  return formatter(locale, "decimal", fractionDigits).format(value);
}

/** US dollars with exactly `fractionDigits` decimals: a bare $, on the side the locale puts it. */
export function formatDollars(locale: string, amount: number, fractionDigits = 0): string {
  return formatter(locale, "currency", fractionDigits).format(amount);
}

/** US dollars in the locale's short form, with two decimals at most: $2.75M, $4.2M, $250K. */
export function formatCompactDollars(locale: string, amount: number): string {
  return formatter(locale, "currency", 2, "compact").format(amount);
}

/** A rate given in percent (4.5 for 4.5%), with exactly `fractionDigits` decimals. */
export function formatPercent(locale: string, percent: number, fractionDigits = 0): string {
  return formatter(locale, "percent", fractionDigits).format(percent / 100);
}
