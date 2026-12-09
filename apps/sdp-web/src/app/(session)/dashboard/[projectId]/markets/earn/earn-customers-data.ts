import { isDecimalString } from "@sdp/solana/amount";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  compareUnsignedDecimals,
  isPositiveDecimal,
  sortByOptionalDecimal,
  sumDecimalStrings,
} from "./earn-decimal";
import { formatProviderAmount, tokenSymbol } from "./earn-format";
import { earnStrategyReferenceKey } from "./earn-strategy";
import { earnVaultHoldingValue } from "./earn-vault-holding";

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
  address: string;
  /** Its strategies, where it holds the most first. */
  strategies: readonly CustomerWalletStrategy[];
  positionCount: number | undefined;
  holding: CustomerHolding;
}

export interface CustomerStrategyRow {
  id: string;
  name: string;
  tokenMint: string | undefined;
  positionCount: number;
  walletCount: number;
  holding: CustomerHolding;
  /** Its part of Held for customers, by the same rule. */
  dollars: CustomerDollarTotal;
  /** The largest wallet first, unread wallets last. */
  wallets: readonly CustomerWalletRow[];
  hasIncompleteWallets: boolean;
}

type StrategyTotal = EarnCorePositionSummary["totalsByStrategy"][number];

function isUsdStable(tokenMint: string): boolean {
  return WELL_KNOWN_TOKEN_BY_MINT.get(tokenMint)?.isUsdStable === true;
}

function readableValue(value: string | undefined): string | undefined {
  return value !== undefined && isDecimalString(value) ? value : undefined;
}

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

/**
 * What decides a row's place in a list: its amounts added at face value. Every Earn deposit token
 * is a stablecoin, so this ranks rows as their dollar values would; it is never shown.
 */
function rankValue(holding: CustomerHolding): string | undefined {
  return holding && sumDecimalStrings(holding.map((amount) => amount.value));
}

/** The largest first and unread last, then by `tieBreak`. */
function largestFirst<Row extends { holding: CustomerHolding }>(
  rows: readonly Row[],
  tieBreak: (left: Row, right: Row) => number
): Row[] {
  return sortByOptionalDecimal(
    [...rows].sort(tieBreak),
    (row) => rankValue(row.holding),
    "descending"
  );
}

function byAddress(left: CustomerWalletRow, right: CustomerWalletRow): number {
  return left.address.localeCompare(right.address);
}

/** A token total's holding: withheld while any position it counts is unread. */
function totalsHolding(
  totals: EarnCorePositionSummary["totalsByToken"],
  positionCount: number
): CustomerHolding {
  let countedPositions = 0;
  const amounts: CustomerAmount[] = [];
  for (const total of totals) {
    countedPositions += total.positionCount;
    const value = total.unavailablePositionCount > 0 ? undefined : readableValue(total.tokenValue);
    if (value === undefined) return undefined;
    amounts.push({ tokenMint: total.tokenMint, value });
  }
  return countedPositions === positionCount ? amounts : undefined;
}

/**
 * The token totals' dollar total. Only a dollar position withholds it; one in another currency is
 * left out whether or not it read. Totals that miss some of `positionCount` withhold it too, since
 * a position they leave out may be in dollars.
 */
function dollarTotal(
  totals: EarnCorePositionSummary["totalsByToken"],
  positionCount: number
): CustomerDollarTotal {
  let countedPositions = 0;
  let leavesOut = false;
  const values: string[] = [];
  for (const total of totals) {
    countedPositions += total.positionCount;
    if (!isUsdStable(total.tokenMint)) {
      leavesOut = true;
      continue;
    }
    const value = total.unavailablePositionCount > 0 ? undefined : readableValue(total.tokenValue);
    if (value === undefined) return { status: "unread" };
    values.push(value);
  }
  if (countedPositions !== positionCount) return { status: "unread" };
  if (values.length === 0 && leavesOut) return { status: "none" };
  // Holding nothing reads as zero, where an empty sum would read as unread.
  const value = values.length === 0 ? "0" : sumDecimalStrings(values);
  return value === undefined ? { status: "unread" } : { status: "read", value, leavesOut };
}

function strategyWallets(strategy: StrategyTotal, id: string): CustomerWalletRow[] {
  const complete = strategy.positions?.length === strategy.positionCount;
  const holdingsByAddress = new Map<string, CustomerHolding[]>();
  for (const address of strategy.ownerAddresses ?? []) holdingsByAddress.set(address, []);
  for (const position of strategy.positions ?? []) {
    const value = readableValue(earnVaultHoldingValue(position));
    const holding = value === undefined ? undefined : [{ tokenMint: position.tokenMint, value }];
    const holdings = holdingsByAddress.get(position.ownerAddress);
    if (holdings) holdings.push(holding);
    else holdingsByAddress.set(position.ownerAddress, [holding]);
  }

  return largestFirst(
    Array.from(
      holdingsByAddress,
      ([address, holdings]): CustomerWalletRow => ({
        address,
        strategies: [{ id, name: strategy.label }],
        positionCount: complete ? holdings.length : undefined,
        holding: complete && holdings.length > 0 ? addHoldings(holdings) : undefined,
      })
    ),
    byAddress
  );
}

function countWalletPositions(wallets: readonly CustomerWalletRow[]): number | undefined {
  let count = 0;
  for (const wallet of wallets) {
    if (wallet.positionCount === undefined) return undefined;
    count += wallet.positionCount;
  }
  return count;
}

/** One wallet across the strategies it holds: where it holds the most leads its list. */
function combineWallets([address, scopes]: [string, CustomerWalletRow[]]): CustomerWalletRow {
  const [first] = scopes;
  if (scopes.length === 1 && first) return first;
  return {
    address,
    strategies: largestFirst(scopes, () => 0).flatMap((scope) => scope.strategies),
    positionCount: countWalletPositions(scopes),
    holding: addHoldings(scopes.map((scope) => scope.holding)),
  };
}

/**
 * Both views of the customer wallets from one snapshot, the largest first in each. A wallet
 * counts once across strategies.
 */
export function buildCustomersPortfolio(summary: EarnCorePositionSummary) {
  const strategies = largestFirst(
    summary.totalsByStrategy.map((strategy): CustomerStrategyRow => {
      const id = earnStrategyReferenceKey(strategy.provider, strategy.providerReference);
      const wallets = strategyWallets(strategy, id);
      return {
        id,
        name: strategy.label,
        tokenMint: strategy.totalsByToken[0]?.tokenMint,
        positionCount: strategy.positionCount,
        walletCount: strategy.walletCount,
        holding: totalsHolding(strategy.totalsByToken, strategy.positionCount),
        dollars: dollarTotal(strategy.totalsByToken, strategy.positionCount),
        wallets,
        hasIncompleteWallets:
          wallets.length !== strategy.walletCount ||
          countWalletPositions(wallets) !== strategy.positionCount,
      };
    }),
    () => 0
  );

  const scopesByAddress = new Map<string, CustomerWalletRow[]>();
  for (const strategy of strategies) {
    for (const wallet of strategy.wallets) {
      const scopes = scopesByAddress.get(wallet.address);
      if (scopes) scopes.push(wallet);
      else scopesByAddress.set(wallet.address, [wallet]);
    }
  }

  return {
    strategies,
    wallets: largestFirst(Array.from(scopesByAddress, combineWallets), byAddress),
    hasIncompleteWallets:
      scopesByAddress.size !== summary.walletCount ||
      strategies.some((row) => row.hasIncompleteWallets),
    held: dollarTotal(summary.totalsByToken, summary.positionCount),
  };
}

/**
 * A token amount as the design writes one: two decimals and the ticker after it, never a dollar
 * sign. An amount under a hundredth reads "<0.01" rather than nothing.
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
  const symbol = bare ? undefined : tokenSymbol(tokenMint);
  if (isPositiveDecimal(value) && compareUnsignedDecimals(value, "0.01") === -1) {
    return `<${formatProviderAmount("0.01", locale, symbol, 2, 2)}`;
  }
  return formatProviderAmount(value, locale, symbol, 2, 2);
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
