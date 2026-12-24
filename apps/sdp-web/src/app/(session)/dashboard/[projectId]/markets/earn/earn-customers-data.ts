import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
import { knownWireDecimal, sortByOptionalDecimal, sumDecimalStrings } from "./earn-decimal";
import { formatEarnAmounts, tokenSymbol } from "./earn-format";
import type { EarnAmountDisplay } from "./earn-row-amount";
import { earnStrategyReferenceKey } from "./earn-strategy";
import { type EarnUnitTotal, sumByUnit } from "./earn-unit";
import { earnVaultHoldingValue } from "./earn-vault-holding";

/** Part of what a row holds, in its deposit token. */
export interface CustomerAmount {
  mint: string;
  value: string;
}

/**
 * The amounts a row holds, or undefined while a position in it could not be read: a total never
 * counts a missing value as zero.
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
  reference?: string;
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
  /** Its part of Wallet holdings, by the same rule. */
  dollars: CustomerDollarTotal;
  /** The largest wallet first, unread wallets last. */
  wallets: readonly CustomerWalletRow[];
  hasIncompleteWallets: boolean;
}

type StrategyTotal = EarnCorePositionSummary["totalsByStrategy"][number];

/** Several holdings as one; one unread part withholds the whole. */
function joinHoldings(holdings: readonly CustomerHolding[]): CustomerHolding {
  return holdings.every((holding) => holding !== undefined) ? holdings.flat() : undefined;
}

/** A row's amounts in the mints `inPart` picks, added at face value; none while it is unread. */
function partValue(
  holding: CustomerHolding,
  inPart: (mint: string) => boolean
): string | undefined {
  if (holding === undefined) return undefined;
  const values = holding.filter(({ mint }) => inPart(mint)).map(({ value }) => value);
  // An empty sum would read as unread, where holding none of them is zero.
  return values.length === 0 ? "0" : sumDecimalStrings(values);
}

function isOtherCurrency(mint: string): boolean {
  return !isWellKnownUsdStableMint(mint);
}

/**
 * The largest first and unread last: by the dollar part, by the rule Wallet holdings follows,
 * then by what a row holds in other currencies, so a strategy in one still leads with its
 * largest wallets, then by `tieBreak`.
 */
function largestFirst<Row extends { holding: CustomerHolding }>(
  rows: readonly Row[],
  tieBreak: (left: Row, right: Row) => number
): Row[] {
  // Each sort keeps the order of rows it ties, so the last one leads.
  const byOtherCurrencies = sortByOptionalDecimal(
    [...rows].sort(tieBreak),
    (row) => partValue(row.holding, isOtherCurrency),
    "descending"
  );
  return sortByOptionalDecimal(
    byOtherCurrencies,
    (row) => partValue(row.holding, isWellKnownUsdStableMint),
    "descending"
  );
}

function byAddress(left: CustomerWalletRow, right: CustomerWalletRow): number {
  return left.address.localeCompare(right.address);
}

/** A token total's holding: withheld while any position it counts is unread. */
function totalsHolding(totals: EarnCorePositionSummary["totalsByToken"]): CustomerHolding {
  const amounts: CustomerAmount[] = [];
  for (const total of totals) {
    const value =
      total.unavailablePositionCount > 0 ? undefined : knownWireDecimal(total.tokenValue);
    if (value === undefined) return undefined;
    amounts.push({ mint: total.tokenMint, value });
  }
  return amounts;
}

/**
 * The token totals' dollar total. Only a dollar position withholds it; one in another currency is
 * left out whether or not it read.
 */
function dollarTotal(totals: EarnCorePositionSummary["totalsByToken"]): CustomerDollarTotal {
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

function strategyWallets(strategy: StrategyTotal, id: string): CustomerWalletRow[] {
  const complete = strategy.positions?.length === strategy.positionCount;
  const holdingsByAddress = new Map<string, CustomerHolding[]>();
  for (const address of strategy.ownerAddresses ?? []) holdingsByAddress.set(address, []);
  for (const position of strategy.positions ?? []) {
    const value = knownWireDecimal(earnVaultHoldingValue(position));
    const holding = value === undefined ? undefined : [{ mint: position.tokenMint, value }];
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
        holding: complete && holdings.length > 0 ? joinHoldings(holdings) : undefined,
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
    reference: first?.reference,
    strategies: largestFirst(scopes, () => 0).flatMap((scope) => scope.strategies),
    positionCount: countWalletPositions(scopes),
    holding: joinHoldings(scopes.map((scope) => scope.holding)),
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
        holding: totalsHolding(strategy.totalsByToken),
        dollars: dollarTotal(strategy.totalsByToken),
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
    held: dollarTotal(summary.totalsByToken),
  };
}

/**
 * A holding as it reads: its dollars, then what it holds in each other token.
 *
 * @param holding - What the row holds.
 * @param locale - The viewer's locale.
 * @param tokenMint - The strategy's token, for a row in one strategy.
 * @returns The holding as it reads. Holding nothing is zero of the strategy's token, or $0.00 for a
 *   wallet across strategies.
 */
export function formatCustomerHolding(
  holding: readonly CustomerAmount[],
  locale: string,
  tokenMint?: string
): string {
  const nothing: EarnUnitTotal = { unit: tokenMint ? { mint: tokenMint } : "USD", value: "0" };
  return formatEarnAmounts(holding.length > 0 ? sumByUnit(holding) : [nothing], locale);
}

/**
 * A row's holding with what a screen reader hears after it: the strategy's stablecoin, which the
 * row shows by its mark alone, while the dollars are all in it.
 *
 * @param holding - What the row holds.
 * @param locale - The viewer's locale.
 * @param tokenMint - The strategy's token, for a row in one strategy.
 * @returns The holding as it reads, and the token to speak.
 */
export function customerHoldingAmount(
  holding: readonly CustomerAmount[],
  locale: string,
  tokenMint?: string
): EarnAmountDisplay {
  const inOneStablecoin =
    tokenMint !== undefined &&
    isWellKnownUsdStableMint(tokenMint) &&
    holding.every(({ mint }) => mint === tokenMint);
  return {
    figure: formatCustomerHolding(holding, locale, tokenMint),
    spokenNote: inOneStablecoin ? tokenSymbol(tokenMint) : undefined,
  };
}

export type CustomerView = "active" | "closed" | "all";

/** Closed is a wallet state. One remaining holding or pending payout keeps
 * the wallet out of Closed, even if another strategy has closed. */
export function customerPortfolio(summary: EarnCorePositionSummary, view: CustomerView) {
  const active = buildCustomersPortfolio(summary);
  const live = new Set(active.wallets.map((wallet) => wallet.address));
  const history = summary.customerHistory?.positions ?? [];
  const pending = new Set(
    history.filter((position) => position.pending).map((position) => position.ownerAddress)
  );
  const strategies = new Map(
    (view === "closed" ? [] : active.strategies).map((row) => [
      row.id,
      { ...row, wallets: [...row.wallets] },
    ])
  );
  const memberships = new Map(
    active.strategies.map((row) => [row.id, new Set(row.wallets.map((wallet) => wallet.address))])
  );
  for (const position of history) {
    const { ownerAddress: address, provider, providerReference, label, tokenMint } = position;
    if (view === "active" && !position.pending) continue;
    if (view === "closed" && (live.has(address) || pending.has(address))) continue;
    const id = earnStrategyReferenceKey(provider, providerReference);
    const members = memberships.get(id) ?? new Set<string>();
    if (members.has(address)) continue;
    members.add(address);
    memberships.set(id, members);
    const row: CustomerStrategyRow & { wallets: CustomerWalletRow[] } = strategies.get(id) ?? {
      id,
      name: label,
      tokenMint,
      walletCount: 0,
      positionCount: 0,
      holding: [],
      dollars: { status: "read" as const, value: "0", leavesOut: false },
      wallets: [],
      hasIncompleteWallets: false,
    };
    const wallet = { address, strategies: [{ id, name: row.name }], holding: [], positionCount: 0 };
    row.wallets.push(wallet);
    row.walletCount += 1;
    strategies.set(id, row);
  }
  const grouped = new Map<string, CustomerWalletRow[]>();
  for (const row of strategies.values())
    for (const wallet of row.wallets) {
      // The strategy preview and the combined wallet list share this project's identity.
      wallet.reference = summary.customerHistory?.references[wallet.address];
      const group = grouped.get(wallet.address) ?? [];
      group.push(wallet);
      grouped.set(wallet.address, group);
    }
  const wallets = largestFirst(Array.from(grouped, combineWallets), byAddress);
  return {
    ...active,
    strategies: [...strategies.values()],
    wallets,
    held: view === "closed" ? dollarTotal([]) : active.held,
    positionCount: view === "closed" ? 0 : summary.positionCount,
    walletCount: wallets.length,
  };
}
