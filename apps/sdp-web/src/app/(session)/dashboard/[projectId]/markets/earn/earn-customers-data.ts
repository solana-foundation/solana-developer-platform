import type {
  EarnCorePositionSummary,
  EarnCoreSummaryPosition,
  EarnCustomer,
  EarnCustomerView,
} from "@sdp/types/earn-core";
import type { EarnCustomersSummary } from "./earn-data";
import { knownWireDecimal, sortByOptionalDecimal, sumDecimalStrings } from "./earn-decimal";
import { formatProviderAmount, formatTickerAmount } from "./earn-format";
import { earnStrategyReferenceKey } from "./earn-strategy";
import { earnVaultHoldingValue } from "./earn-vault-holding";
import { isWellKnownUsdStableMint } from "./holdings/holdings-allocation";

/** One mint's part of what a row holds. */
export interface CustomerAmount {
  tokenMint: string;
  value: string;
}

/**
 * What a row holds, one amount per mint, or undefined while a position in it could not be read:
 * a total never counts a missing value as zero.
 */
export type CustomerHolding = readonly CustomerAmount[] | undefined;

/**
 * A dollar total: the dollar stablecoin holdings added up, every other currency left out. It is
 * withheld while a dollar position in it is unread, and there is none while nothing held is in
 * dollars.
 */
export type CustomerDollarTotal =
  | { status: "read"; value: string; leavesOut: boolean }
  | { status: "unread" }
  | { status: "none" };

/** A strategy a wallet holds, as the By wallet list names it. */
export interface CustomerWalletStrategy {
  id: string;
  name: string;
}

export interface CustomerWalletRow {
  reference: string | null;
  address: string;
  strategies: readonly CustomerWalletStrategy[];
  positionCount: number;
  holding: CustomerHolding;
}

export interface CustomerStrategyRow {
  id: string;
  provider: string;
  providerReference: string;
  name: string;
  tokenMint: string;
  positionCount: number;
  walletCount: number;
  holding: CustomerHolding;
  /** Its part of Wallet holdings, by the same rule. */
  dollars: CustomerDollarTotal;
}

type StrategyTotal = EarnCorePositionSummary["totalsByStrategy"][number];

/** Adds holdings mint by mint; one unread part withholds the whole sum. */
function addHoldings(holdings: readonly CustomerHolding[]): CustomerHolding {
  const valuesByMint = new Map<string, string[]>();
  for (const holding of holdings) {
    if (holding === undefined) return undefined;
    for (const { tokenMint, value } of holding) {
      const values = valuesByMint.get(tokenMint);
      if (values) values.push(value);
      else valuesByMint.set(tokenMint, [value]);
    }
  }
  const amounts: CustomerAmount[] = [];
  for (const [tokenMint, values] of valuesByMint) {
    const value = sumDecimalStrings(values);
    if (value === undefined) return undefined;
    amounts.push({ tokenMint, value });
  }
  return amounts;
}

/** A row's amounts in the mints `inPart` picks, added at face value; none while it is unread. */
function partValue(
  holding: CustomerHolding,
  inPart: (tokenMint: string) => boolean
): string | undefined {
  if (holding === undefined) return undefined;
  const values = holding.filter(({ tokenMint }) => inPart(tokenMint)).map(({ value }) => value);
  // An empty sum would read as unread, where holding none of them is zero.
  return values.length === 0 ? "0" : sumDecimalStrings(values);
}

function isOtherCurrency(tokenMint: string): boolean {
  return !isWellKnownUsdStableMint(tokenMint);
}

/**
 * The largest first and unread last: by the dollar part, by the rule Wallet holdings follows,
 * then by what a row holds in other currencies.
 */
function largestFirst<Row extends { holding: CustomerHolding }>(rows: readonly Row[]): Row[] {
  // Each sort keeps the order of rows it ties, so the last one leads.
  const byOtherCurrencies = sortByOptionalDecimal(
    [...rows],
    (row) => partValue(row.holding, isOtherCurrency),
    "descending"
  );
  return sortByOptionalDecimal(
    byOtherCurrencies,
    (row) => partValue(row.holding, isWellKnownUsdStableMint),
    "descending"
  );
}

/** A token total's holding: withheld while any position it counts is unread. */
function totalsHolding(totals: EarnCorePositionSummary["totalsByToken"]): CustomerHolding {
  const amounts: CustomerAmount[] = [];
  for (const total of totals) {
    const value =
      total.unavailablePositionCount > 0 ? undefined : knownWireDecimal(total.tokenValue);
    if (value === undefined) return undefined;
    amounts.push({ tokenMint: total.tokenMint, value });
  }
  return amounts;
}

/**
 * The token totals' dollar total. Only a dollar position withholds it; one in another currency is
 * left out whether or not it read.
 */
export function dollarTotal(totals: EarnCorePositionSummary["totalsByToken"]): CustomerDollarTotal {
  let leavesOut = false;
  const values: string[] = [];
  for (const total of totals) {
    if (!isWellKnownUsdStableMint(total.tokenMint)) {
      leavesOut = true;
      continue;
    }
    const value =
      total.unavailablePositionCount > 0 ? undefined : knownWireDecimal(total.tokenValue);
    if (value === undefined) return { status: "unread" };
    values.push(value);
  }
  if (values.length === 0 && leavesOut) return { status: "none" };
  // Holding nothing reads as zero, where an empty sum would read as unread.
  const value = values.length === 0 ? "0" : sumDecimalStrings(values);
  return value === undefined ? { status: "unread" } : { status: "read", value, leavesOut };
}

export function positionsHolding(positions: readonly EarnCoreSummaryPosition[]): CustomerHolding {
  return addHoldings(
    positions.map((position) => {
      const value = knownWireDecimal(earnVaultHoldingValue(position));
      return value === undefined ? undefined : [{ tokenMint: position.tokenMint, value }];
    })
  );
}

export function liveStrategiesInView(view: EarnCustomerView): boolean {
  switch (view) {
    case "active":
    case "all":
      return true;
    case "closed":
      return false;
    default: {
      const exhaustive: never = view;
      throw new Error(`Unhandled customer view: ${String(exhaustive)}`);
    }
  }
}

export function customerStrategyRows(
  summary: EarnCustomersSummary,
  view: EarnCustomerView
): CustomerStrategyRow[] {
  const live = new Map<string, StrategyTotal>(
    liveStrategiesInView(view)
      ? summary.totalsByStrategy.map((strategy) => [
          earnStrategyReferenceKey(strategy.provider, strategy.providerReference),
          strategy,
        ])
      : []
  );
  return largestFirst(
    summary.customerTotals[view].strategies.map((strategy): CustomerStrategyRow => {
      const id = earnStrategyReferenceKey(strategy.provider, strategy.providerReference);
      const total = live.get(id);
      return {
        id,
        provider: strategy.provider,
        providerReference: strategy.providerReference,
        name: strategy.label,
        tokenMint: strategy.tokenMint,
        walletCount: strategy.walletCount,
        positionCount: total === undefined ? 0 : total.positionCount,
        holding: total === undefined ? [] : totalsHolding(total.totalsByToken),
        dollars:
          total === undefined
            ? { status: "read", value: "0", leavesOut: false }
            : dollarTotal(total.totalsByToken),
      };
    })
  );
}

function recordsInView(view: EarnCustomerView, history: EarnCustomer["history"]) {
  switch (view) {
    case "active":
      return history.filter((record) => record.pending);
    case "closed":
    case "all":
      return history;
    default: {
      const exhaustive: never = view;
      throw new Error(`Unhandled customer view: ${String(exhaustive)}`);
    }
  }
}

export function customerWalletRow(
  customer: EarnCustomer,
  view: EarnCustomerView
): CustomerWalletRow {
  const strategies = new Map<string, CustomerWalletStrategy>();
  for (const { provider, providerReference, label } of [
    ...customer.positions,
    ...recordsInView(view, customer.history),
  ]) {
    const id = earnStrategyReferenceKey(provider, providerReference);
    if (!strategies.has(id)) strategies.set(id, { id, name: label });
  }
  return {
    address: customer.ownerAddress,
    reference: customer.reference,
    strategies: [...strategies.values()],
    positionCount: customer.positions.length,
    holding: positionsHolding(customer.positions),
  };
}

/**
 * Customer records preserve the full token balance, including sub-cent amounts.
 *
 * @param amount - The mint and its decimal amount.
 * @param locale - The viewer's locale.
 * @param bare - Leave the ticker off, where the row above already names it.
 * @returns The amount as it reads.
 */
export function formatCustomerAmount(
  { tokenMint, value }: CustomerAmount,
  locale: string,
  bare = false
): string {
  return formatTickerAmount(value, tokenMint, locale, bare);
}

/** What sits between a holding's amounts as it reads. */
export const CUSTOMER_HOLDING_SEPARATOR = ", ";

/** One amount of a holding as it reads, keyed by its mint. */
export interface CustomerHoldingPart {
  key: string;
  text: string;
}

/**
 * A holding as it reads, amount by amount: each mint's, or "0.00" alone when it holds nothing.
 * Amounts in `bareMint` leave the ticker off.
 *
 * @param holding - What the row holds.
 * @param locale - The viewer's locale.
 * @param bareMint - The mint the row above already names.
 * @returns Each amount as it reads, in the holding's order.
 */
export function customerHoldingParts(
  holding: readonly CustomerAmount[],
  locale: string,
  bareMint?: string
): readonly CustomerHoldingPart[] {
  if (holding.length === 0) {
    return [{ key: "none", text: formatProviderAmount("0", locale, undefined, 2, 2) }];
  }
  return holding.map((amount) => ({
    key: amount.tokenMint,
    text: formatCustomerAmount(amount, locale, amount.tokenMint === bareMint),
  }));
}

/**
 * A holding as it reads: each mint's amount, joined. Amounts in `bareMint` leave the ticker off.
 *
 * @param holding - What the row holds.
 * @param locale - The viewer's locale.
 * @param bareMint - The mint the row above already names.
 * @returns The holding as it reads, "0.00" when it holds nothing.
 */
export function formatCustomerHolding(
  holding: readonly CustomerAmount[],
  locale: string,
  bareMint?: string
): string {
  return customerHoldingParts(holding, locale, bareMint)
    .map(({ text }) => text)
    .join(CUSTOMER_HOLDING_SEPARATOR);
}
