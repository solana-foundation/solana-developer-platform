const USD_STABLECOINS = new Set(["USDC", "USDG", "PYUSD", "USDT"]);

/** "$" for dollar stablecoins, otherwise nothing: never imply a peg we lack. */
export function currencyPrefix(symbol: string): string {
  return USD_STABLECOINS.has(symbol) ? "$" : "";
}

const CENTS = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const SUBCENT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** The unsigned digits a money figure renders with: sub-cent values get four places. */
function displayDigits(magnitude: number): string {
  return (magnitude > 0 && magnitude < 0.01 ? SUBCENT : CENTS).format(
    magnitude
  );
}

function isZeroDigits(digits: string): boolean {
  return !/[1-9]/.test(digits);
}

/**
 * Whether a figure rounds to zero at this formatter's display precision.
 */
export function roundsToZero(value: string): boolean {
  const amount = Number(value);
  return (
    Number.isFinite(amount) && isZeroDigits(displayDigits(Math.abs(amount)))
  );
}

function amountSign(
  amount: number,
  digits: string,
  signed: boolean
): "" | "-" | "+" {
  if (isZeroDigits(digits)) return "";
  if (amount < 0) return "-";
  return signed ? "+" : "";
}

/**
 * Bank-style money. Dollar stablecoins render as dollars; anything else keeps
 * its ticker so the number is never misread.
 */
export function formatAmount(
  value: string,
  symbol: string,
  options?: { signed?: boolean }
): string {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "—";
  const digits = displayDigits(Math.abs(amount));
  const sign = amountSign(amount, digits, options?.signed === true);
  return USD_STABLECOINS.has(symbol)
    ? `${sign}$${digits}`
    : `${sign}${digits} ${symbol}`;
}

/** Label the magnitude of the signed net result in the savings card. */
export function formatSavingsReturn(
  value: string,
  symbol: string
): { detail: string; positive?: boolean } {
  const loss = value.startsWith("-");
  const magnitude = loss ? value.slice(1) : value;
  const amount = Number(magnitude);
  if (!Number.isFinite(amount)) return { detail: "Earnings unavailable" };
  if (amount === 0) return { detail: "Nothing earned yet" };
  const display =
    amount < 0.01
      ? `<${formatAmount("0.01", symbol)}`
      : formatAmount(magnitude, symbol);
  return { detail: `${display} ${loss ? "loss" : "earned"}`, positive: !loss };
}

const QUEUE_DISCOUNT = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 2,
});
const QUEUE_DAYS = new Intl.NumberFormat("en-US", {
  style: "unit",
  unit: "day",
  unitDisplay: "long",
  maximumFractionDigits: 1,
});
const QUEUE_HOURS = new Intl.NumberFormat("en-US", {
  style: "unit",
  unit: "hour",
  unitDisplay: "long",
  maximumFractionDigits: 1,
});

/** A queued withdrawal's terms: what a solver takes, and how long solvers have to fill it. */
export function formatQueueTerms(
  discountBps: number,
  fillWindowSeconds: number
): string {
  const hours = fillWindowSeconds / 3_600;
  const window =
    hours >= 24 ? QUEUE_DAYS.format(hours / 24) : QUEUE_HOURS.format(hours);
  return `A solver takes a ${QUEUE_DISCOUNT.format(discountBps / 10_000)} discount and has ${window} to fill it.`;
}

const APY = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const TIME = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
});

export function formatApy(value: string | undefined): string {
  const apy = Number(value);
  if (value === undefined || !Number.isFinite(apy)) return "Variable APY";
  return `${APY.format(apy)} APY`;
}

export function formatDate(value: string): string {
  return DATE.format(new Date(value));
}

export function formatTime(value: string): string {
  return TIME.format(new Date(value));
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * A token amount exactly as SDP reported it, never rounded: money in the
 * account token, else its raw value and short mint, so recovered strategy
 * shares never read as dollars.
 *
 * @param amount - The amount and its mint.
 * @param token - The account token.
 * @returns A display string.
 */
export function formatTokenAmount(
  amount: { mint: string; value: string },
  token: { mint: string; symbol: string }
): string {
  if (amount.mint !== token.mint)
    return `${amount.value} (${shortAddress(amount.mint)})`;
  const digits = formatExactDecimal(amount.value);
  return USD_STABLECOINS.has(token.symbol)
    ? `$${digits}`
    : `${digits} ${token.symbol}`;
}

/** Thousands separators on a whole-number string, without leading zeros. */
function groupWhole(whole: string): string {
  return whole.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * A decimal string exactly as given, with thousands separators and at least
 * two decimals, never rounded: a typed amount reads back digit for digit.
 *
 * @param value - An unsigned decimal string.
 * @returns The grouped digits, without currency.
 */
export function formatExactDecimal(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  return `${groupWhole(whole)}.${fraction.padEnd(2, "0")}`;
}

/**
 * A share count exactly as given, for amounts a transaction enforces.
 *
 * @param value - An unsigned decimal string.
 * @returns The grouped count with its unit.
 */
export function formatExactShares(value: string): string {
  const [whole, fraction] = value.split(".");
  const digits = fraction
    ? `${groupWhole(whole)}.${fraction}`
    : groupWhole(whole);
  return `${digits} ${Number(value) === 1 ? "share" : "shares"}`;
}
