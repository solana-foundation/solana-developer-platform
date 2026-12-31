"use client";

import { decimalStringFromNumber, multiplyDecimalAmounts } from "@sdp/payments/decimal";
import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import type { EarnCorePosition, EarnCoreStrategy } from "@sdp/types/earn-core";
import { assertNever, type PaymentsDashboardWallet } from "@sdp/types/payments";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import {
  EarnPageLimitError,
  fetchAllCursorPages,
  fetchEarnStrategies,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import {
  compareUnsignedDecimals,
  sumDecimalStrings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import {
  isHeldBalance,
  resolveUsdBalanceValue,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { EarnPositionsQuery } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";

const EMPTY: ReadonlyMap<string, string> = new Map();
const NO_HOLDINGS: ReadonlyMap<string, EarnReceiptHolding> = new Map();
const NO_QUOTES: ReadonlyMap<string, number> = new Map();
/** The API's page ceiling: one custody wallet's holdings almost always fit in one page. */
const WALLET_HOLDINGS_PAGE_SIZE = 100;

/**
 * Whether Earn runs here, so receipt tokens can be valued: a surface reads anything only to
 * value them (another wallet's quotes) behind this.
 */
export function useEarnValuationOpen(): boolean {
  return useEarnOpenProjectId() !== null;
}

/** Whether this deployment and organization run Earn, so its reads may be made. */
function useEarnOpenProjectId(): string | null {
  const workspace = useOptionalDashboardWorkspace();
  const projectId = useParams<{ projectId?: string }>()?.projectId;
  const earnOpen = workspace?.flags.markets === true && workspace.flags.earn;
  return earnOpen && projectId ? projectId : null;
}

/**
 * The receipt tokens SDP's own Earn vaults mint, keyed by mint, valued by the strategy's name.
 *
 * @param strategies - Discovery's strategies, in order.
 * @returns Each strategy's share mint mapped to its name; strategies without one are skipped,
 * and the first name for a mint wins.
 */
export function receiptTokensFromStrategies(
  strategies: readonly { name: string; shareMint?: string }[]
): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  for (const strategy of strategies) {
    if (strategy.shareMint && !tokens.has(strategy.shareMint)) {
      tokens.set(strategy.shareMint, strategy.name);
    }
  }
  return tokens;
}

/**
 * The deposit token behind each receipt token, keyed by share mint: the strategy's one deposit
 * mint. A strategy that takes several has no single token to stand for its shares and is
 * skipped, as is one without a share mint; the first strategy for a mint wins.
 *
 * @param strategies - Discovery's strategies, in order.
 * @returns Each share mint mapped to its strategy's deposit mint.
 */
export function receiptDepositMintsFromStrategies(
  strategies: readonly { shareMint?: string; depositMints: readonly string[] }[]
): ReadonlyMap<string, string> {
  const mints = new Map<string, string>();
  const seen = new Set<string>();
  for (const strategy of strategies) {
    if (!strategy.shareMint || seen.has(strategy.shareMint)) continue;
    seen.add(strategy.shareMint);
    const [depositMint, ...others] = strategy.depositMints;
    if (depositMint && others.length === 0) mints.set(strategy.shareMint, depositMint);
  }
  return mints;
}

/**
 * Discovery's strategies for the current project, read once for every receipt-token hook. It
 * shares the default shelf read with `useEarnStrategies` (same key and fetcher), so an Earn page
 * and the receipt-token marks it draws fetch the catalogue once. Unlike that hook it reads only
 * where Earn runs. The dashboard scopes the SWR cache per project, so the key needs no project.
 */
function useReceiptStrategies(): readonly EarnCoreStrategy[] | undefined {
  const projectId = useEarnOpenProjectId();
  const key = projectId ? earnQueryKeys.strategies({ cluster: "environment-default" }) : null;
  // A name or a mark keeps the catalogue already read; the Earn pages that show the shelf refresh
  // it. Dedupe stays at the dashboard default: a longer window on this shared key would swallow
  // the holdings shelf's five-minute refresh when this hook mounts first.
  const { data } = useSWR(key, () => fetchEarnStrategies(), {
    keepPreviousData: true,
    revalidateIfStale: false,
    revalidateOnFocus: false,
  });
  // `keepPreviousData` would keep the last catalogue after Earn turns off; drop it with the key.
  return key === null ? undefined : data;
}

/**
 * SDP's Earn receipt tokens for the current project's cluster: the share mints of the
 * strategies Earn discovery lists, which are exactly the shelf. The API reads each vault's share
 * mint on chain, so a new vault needs no dashboard change. A vault that leaves the shelf drops
 * out, and a holding in it reads as an unknown mint.
 *
 * Empty while loading, when the deployment or organization has no Earn, and when the read
 * fails: the tokens then read as unknown mints, which is the safe side. Outside a project
 * (component tests) there is no Earn to read.
 *
 * @returns Receipt-token mints mapped to their strategy's name.
 */
export function useEarnReceiptTokens(): ReadonlyMap<string, string> {
  const strategies = useReceiptStrategies();
  return useMemo(
    () => (strategies ? receiptTokensFromStrategies(strategies) : EMPTY),
    [strategies]
  );
}

/**
 * The deposit token behind each of SDP's Earn receipt tokens, so a receipt token wears its
 * deposit token's mark as Earn's own pages show a position. Read and emptied as
 * {@link useEarnReceiptTokens} is.
 *
 * @returns Receipt-token mints mapped to their strategy's deposit mint.
 */
export function useEarnReceiptDepositMints(): ReadonlyMap<string, string> {
  const strategies = useReceiptStrategies();
  return useMemo(
    () => (strategies ? receiptDepositMintsFromStrategies(strategies) : EMPTY),
    [strategies]
  );
}

/**
 * Display names by mint with SDP's receipt tokens added. A receipt token's name comes from the
 * API's catalogue, so it replaces whatever symbol the token reports for itself.
 *
 * @param symbols - Names a surface already holds, by mint.
 * @param receiptTokens - From {@link useEarnReceiptTokens}.
 * @returns The merged names.
 */
export function withReceiptTokenNames(
  symbols: Readonly<Record<string, string>>,
  receiptTokens: ReadonlyMap<string, string>
): Record<string, string> {
  return { ...symbols, ...Object.fromEntries(receiptTokens) };
}

/** One custody wallet's Earn holding, as its receipt-token balance row shows it. */
export interface EarnReceiptHolding {
  /** The strategy's name. */
  label: string;
  /** The deposit token `tokenValue` is in. */
  tokenMint: string;
  /** Shares SDP counts in the position; absent when the provider read failed. */
  shares?: string;
  /** The shares' value in the deposit token; absent when the provider read failed. */
  tokenValue?: string;
}

/**
 * A wallet's Earn holdings by receipt-token mint. A mint held in two positions (a vault SDP
 * reopened) has no single figure to show, so it keeps its name and drops its value.
 *
 * @param positions - The wallet's positions, from `GET /v1/earn/positions?walletId=`.
 * @returns Each share mint mapped to its holding.
 */
export function receiptHoldingsFromPositions(
  positions: readonly Pick<
    EarnCorePosition,
    "label" | "shareMint" | "tokenMint" | "shares" | "tokenValue"
  >[]
): ReadonlyMap<string, EarnReceiptHolding> {
  const holdings = new Map<string, EarnReceiptHolding>();
  for (const position of positions) {
    const first = holdings.get(position.shareMint);
    if (first) {
      holdings.set(position.shareMint, { label: first.label, tokenMint: first.tokenMint });
      continue;
    }
    const holding: EarnReceiptHolding = { label: position.label, tokenMint: position.tokenMint };
    if (position.shares !== undefined) holding.shares = position.shares;
    if (position.tokenValue !== undefined) holding.tokenValue = position.tokenValue;
    holdings.set(position.shareMint, holding);
  }
  return holdings;
}

function isDefined<Value>(value: Value | undefined): value is Value {
  return value !== undefined;
}

/**
 * A project's Earn holdings by receipt-token mint, summed across its custody wallets, for
 * balances aggregated over those wallets. Each position reads the shares its wallet's address
 * holds on chain, so positions are told apart by address, not custody wallet id: two custody
 * wallets on one address would each report the same shares. A mint keeps its name but drops
 * its value when one address holds it in two positions (a reopened vault, as in
 * `receiptHoldingsFromPositions`, or two custody wallets on one address), when a position's
 * wallet is not among the project's, when its positions name different deposit tokens, or when
 * any of their figures is unread: a partial sum would understate the holding, a repeated one
 * overstate it.
 *
 * @param positions - The project's wallet positions, from `GET /v1/earn/positions?sourceType=wallet`.
 * @param walletAddresses - Each of the project's custody wallets (`cwlt_…`) mapped to its address.
 * @returns Each share mint mapped to its holding across the project's wallets.
 */
export function projectReceiptHoldingsFromPositions(
  positions: readonly Pick<
    EarnCorePosition,
    "source" | "label" | "shareMint" | "tokenMint" | "shares" | "tokenValue"
  >[],
  walletAddresses: ReadonlyMap<string, string>
): ReadonlyMap<string, EarnReceiptHolding> {
  type Held = (typeof positions)[number];
  const byMint = new Map<string, [Held, ...Held[]]>();
  for (const position of positions) {
    const group = byMint.get(position.shareMint);
    if (group) group.push(position);
    else byMint.set(position.shareMint, [position]);
  }
  const holdings = new Map<string, EarnReceiptHolding>();
  for (const [mint, held] of byMint) {
    const [first] = held;
    const holding: EarnReceiptHolding = { label: first.label, tokenMint: first.tokenMint };
    holdings.set(mint, holding);
    const addresses = held.map((position) =>
      "walletId" in position.source ? walletAddresses.get(position.source.walletId) : undefined
    );
    const known = addresses.filter(isDefined);
    if (known.length !== held.length || new Set(known).size !== held.length) continue;
    if (held.some((position) => position.tokenMint !== first.tokenMint)) continue;
    const shares = held.map((position) => position.shares).filter(isDefined);
    const values = held.map((position) => position.tokenValue).filter(isDefined);
    if (shares.length !== held.length || values.length !== held.length) continue;
    const totalShares = sumDecimalStrings(shares);
    const totalValue = sumDecimalStrings(values);
    if (totalShares === undefined || totalValue === undefined) continue;
    holding.shares = totalShares;
    holding.tokenValue = totalValue;
  }
  return holdings;
}

/**
 * A receipt-token balance's value in its deposit token. Shown only when the position counts
 * exactly the shares the wallet holds on chain: a quote-based provider's value does not scale
 * to another share count, and shares in flight (a pending withdrawal) leave the position's
 * figures, so any other balance has no value SDP can state.
 *
 * @param holding - The wallet's holding of this receipt token.
 * @param uiAmount - The balance row's share count.
 * @returns The deposit-token value, or undefined.
 */
export function receiptHoldingValue(
  holding: EarnReceiptHolding | undefined,
  uiAmount: string
): string | undefined {
  if (holding?.shares === undefined || holding.tokenValue === undefined) return undefined;
  if (compareUnsignedDecimals(holding.tokenValue, "0") === undefined) return undefined;
  return compareUnsignedDecimals(holding.shares, uiAmount) === 0 ? holding.tokenValue : undefined;
}

/**
 * A wallet's balances with each receipt token valued in dollars, for totals: its holding's
 * deposit-token value (where `receiptHoldingValue` states one) times the deposit token's quoted
 * market price from the same read. Without a quote there is no dollar value to state: a wallet
 * that deposited all its USDC has no USDC row, and a dollar per USDC would overstate the shares
 * during a depeg. A balance the API already priced keeps that price, and any other receipt token
 * stays unpriced, out of the total.
 *
 * @param balances - The wallet's balances.
 * @param holdings - From {@link useWalletEarnHoldings}.
 * @param quotes - Market prices by mint read alongside these balances (another wallet's rows in
 * the same read), for a deposit token this list does not hold. A quote, never an assumed $1.
 * @returns The balances, with `usdValue` set on the receipt tokens it can state.
 */
export function withReceiptHoldingValues(
  balances: readonly CustodyWalletTokenBalance[],
  holdings: ReadonlyMap<string, EarnReceiptHolding>,
  quotes: ReadonlyMap<string, number> = NO_QUOTES
): CustodyWalletTokenBalance[] {
  return balances.map((balance) => {
    if (typeof balance.usdValue === "number") return balance;
    const holding = holdings.get(balance.mint);
    const value = receiptHoldingValue(holding, balance.uiAmount);
    if (value === undefined || holding === undefined) return balance;
    const unitPrice =
      balances.find((row) => row.mint === holding.tokenMint)?.usdPrice ??
      quotes.get(holding.tokenMint);
    if (typeof unitPrice !== "number" || !Number.isFinite(unitPrice)) return balance;
    // `receiptHoldingValue` vouched for `value` as a decimal, and the price is finite. The
    // product is exact; it turns into a number only for the display total.
    const usdValue = Number(multiplyDecimalAmounts(value, decimalStringFromNumber(unitPrice)));
    return Number.isFinite(usdValue) ? { ...balance, usdValue } : balance;
  });
}

/**
 * Display names by mint with a wallet's receipt tokens added: its own holdings' strategy names
 * over discovery's, over whatever the surface already held.
 *
 * @param symbols - Names a surface already holds, by mint.
 * @param receiptTokens - From {@link useEarnReceiptTokens}.
 * @param holdings - From {@link useWalletEarnHoldings}.
 * @returns The merged names.
 */
export function withWalletReceiptTokenNames(
  symbols: Readonly<Record<string, string>>,
  receiptTokens: ReadonlyMap<string, string>,
  holdings: ReadonlyMap<string, EarnReceiptHolding>
): Record<string, string> {
  const names = withReceiptTokenNames(symbols, receiptTokens);
  for (const [mint, holding] of holdings) names[mint] = holding.label;
  return names;
}

/** Custody wallets asked for together, and the one read that answers them all. */
interface WalletPositionsBatch {
  walletIds: Set<string>;
  /** Undefined when each wallet reads its own instead. */
  positions: Promise<EarnCorePosition[] | undefined>;
}

let openBatch: WalletPositionsBatch | undefined;

/** Projects with more positions than one read pages through. */
const oversizedProjects = new Set<string | null>();

function openWalletPositionsBatch(projectId: string | null): WalletPositionsBatch {
  const walletIds = new Set<string>();
  const read = async () => {
    // A task, not a microtask: back on the page, SWR asks for each card in a callback of its own.
    await new Promise((resolve) => setTimeout(resolve));
    openBatch = undefined;
    if (walletIds.size === 1 || oversizedProjects.has(projectId)) return undefined;
    try {
      return await readProjectWalletPositions();
    } catch (cause) {
      if (!(cause instanceof EarnPageLimitError)) throw cause;
      oversizedProjects.add(projectId);
      return undefined;
    }
  };
  return { walletIds, positions: read() };
}

/**
 * One custody wallet's positions. Every card on Wallets asks for its own, and the API counts each
 * request against the person's positions quota, so wallets asked for together share one read,
 * unless the project holds more than that read takes.
 *
 * It answers with plain data: SWR's comparison hashes a `Map` as empty, so a read that returned
 * new holdings in one would compare equal to the old and never reach the page.
 */
async function readWalletPositions(
  projectId: string | null,
  custodyWalletId: string
): Promise<EarnCorePosition[]> {
  openBatch ??= openWalletPositionsBatch(projectId);
  openBatch.walletIds.add(custodyWalletId);
  const shared = await openBatch.positions;
  // Earn's `walletId` filter names the custody wallet (`cwlt_…`), not the provider wallet id.
  if (shared === undefined)
    return readPositions("Earn wallet holdings", { walletId: custodyWalletId });
  return shared.filter(({ source }) => "walletId" in source && source.walletId === custodyWalletId);
}

/** Every position the project's custody wallets hold. */
async function readProjectWalletPositions() {
  return readPositions("Earn project holdings", { sourceType: "wallet" });
}

async function readPositions(subject: string, filter: EarnPositionsQuery) {
  return fetchAllCursorPages({
    subject,
    pageSize: WALLET_HOLDINGS_PAGE_SIZE,
    async fetchPage(before) {
      const query: EarnPositionsQuery = { ...filter, limit: WALLET_HOLDINGS_PAGE_SIZE };
      if (before) query.before = before;
      const page = await earnDashboardClient.positions(query);
      return { items: page.positions, hasMore: page.hasMore, nextCursor: page.nextCursor };
    },
  });
}

const UNREAD_SIGNATURE = "unread:";

/**
 * What a holdings read watches the balances for: `unwatched` without balances, `kept` with
 * positions to compare share counts against, `failed_first` after a first read failed with no
 * positions to compare, and `pending` while the first read is in flight.
 */
type HoldingsWatch = "unwatched" | "kept" | "failed_first" | "pending";

function holdingsWatch(
  balances: readonly CustodyWalletTokenBalance[] | undefined,
  positions: readonly EarnCorePosition[] | undefined,
  failed: boolean
): HoldingsWatch {
  if (!balances) return "unwatched";
  if (positions) return "kept";
  return failed ? "failed_first" : "pending";
}

/**
 * The balances a read is out of step with, as one string, empty when none are: with kept
 * positions, the share counts that stop matching them; after a failed first read, every
 * balance, so any change reads again.
 */
function staleSignature(
  watch: HoldingsWatch,
  balances: readonly CustodyWalletTokenBalance[],
  holdings: ReadonlyMap<string, EarnReceiptHolding>
): string {
  switch (watch) {
    case "unwatched":
    case "pending":
      return "";
    case "kept":
      return staleHoldingsSignature(balances, holdings);
    case "failed_first":
      return `${UNREAD_SIGNATURE}${balanceSignature(balances)}`;
    default:
      return assertNever(watch);
  }
}

/** Every balance's mint and amount, as one string. */
function balanceSignature(balances: readonly CustodyWalletTokenBalance[]): string {
  return balances
    .map((balance) => `${balance.mint}:${balance.uiAmount}`)
    .sort()
    .join(",");
}

/**
 * The receipt-token balances whose share count differs from the holding SDP read, as one
 * string, empty when every holding matches. A holding without a share count (a failed provider
 * read, a reopened vault) is not compared.
 */
function staleHoldingsSignature(
  balances: readonly CustodyWalletTokenBalance[],
  holdings: ReadonlyMap<string, EarnReceiptHolding>
): string {
  return balances
    .filter((balance) => {
      const shares = holdings.get(balance.mint)?.shares;
      return shares !== undefined && compareUnsignedDecimals(shares, balance.uiAmount) !== 0;
    })
    .map((balance) => `${balance.mint}:${balance.uiAmount}`)
    .sort()
    .join(",");
}

/**
 * One custody wallet's Earn holdings by receipt-token mint, so its balances can name each
 * receipt token and value it in the deposit token. The positions SDP tracks for the wallet,
 * hydrated live by the API, which reads each vault's share mint on chain. A receipt token SDP
 * did not deposit (sent in from elsewhere) is not among them.
 *
 * Empty while loading, without Earn, and when the read fails: the row then falls back to
 * discovery's name and shows no value.
 *
 * Given the wallet's balances, it reads the holdings again when a receipt token's share count
 * stops matching them (a second deposit while the page is open), once per new count: a
 * mismatch that persists, like shares in a pending withdrawal, costs one read, not a loop. Pass
 * them from one caller only; the others share its read through the key.
 *
 * @param custodyWalletId - The custody wallet's id (`cwlt_…`), which Earn positions name.
 * @param balances - The wallet's balances, to watch for share changes.
 * @returns Share mints mapped to the wallet's holding.
 */
export function useWalletEarnHoldings(
  custodyWalletId: string,
  balances?: readonly CustodyWalletTokenBalance[]
): ReadonlyMap<string, EarnReceiptHolding> {
  const projectId = useEarnOpenProjectId();
  return useEarnHoldings(
    projectId ? earnQueryKeys.walletHoldings(projectId, custodyWalletId) : null,
    () => readWalletPositions(projectId, custodyWalletId),
    receiptHoldingsFromPositions,
    balances
  );
}

/**
 * The project's Earn holdings by receipt-token mint, summed across its custody wallets, so the
 * Overview's aggregate balances can value each receipt token as the wallet pages do. It reads
 * only while some held token has no price, and the read is keyed by those tokens, so a first
 * deposit reads fresh positions instead of reusing a recent read that predates it. Empty while
 * loading, without Earn, and when the read fails: the token then stays out of the total.
 * Re-reads on a share-count mismatch as {@link useWalletEarnHoldings} does.
 *
 * @param balances - The project's aggregate balances.
 * @param wallets - The project's custody wallets, whose addresses tell positions apart.
 * @returns Share mints mapped to the project's holding.
 */
export function useProjectEarnHoldings(
  balances: readonly CustodyWalletTokenBalance[],
  wallets: readonly Pick<PaymentsDashboardWallet, "id" | "publicKey">[]
): ReadonlyMap<string, EarnReceiptHolding> {
  return useProjectEarnHoldingsRead(balances, wallets).holdings;
}

function useProjectEarnHoldingsRead(
  balances: readonly CustodyWalletTokenBalance[],
  wallets: readonly Pick<PaymentsDashboardWallet, "id" | "publicKey">[]
): EarnHoldingsRead {
  const projectId = useEarnOpenProjectId();
  const unpricedMints = unpricedMintsSignature(balances);
  const walletAddresses = useMemo(
    () => new Map(wallets.map((wallet) => [wallet.id, wallet.publicKey])),
    [wallets]
  );
  const toHoldings = useCallback(
    (positions: EarnCorePosition[]) =>
      projectReceiptHoldingsFromPositions(positions, walletAddresses),
    [walletAddresses]
  );
  return useEarnHoldingsRead(
    projectId && unpricedMints ? earnQueryKeys.projectHoldings(projectId, unpricedMints) : null,
    readProjectWalletPositions,
    toHoldings,
    balances
  );
}

/** Balances with their Earn receipt tokens valued, for a dollar total. */
export interface ValuedBalances {
  /** The balances, each receipt token SDP can value carrying its `usdValue`. */
  balances: CustodyWalletTokenBalance[];
  /**
   * The first holdings read is in flight: the total would leave the receipt tokens out and
   * then jump when they land, so a surface holds its figure until this clears. A failed read
   * clears it, leaving the tokens out of the total, as without Earn.
   */
  valuing: boolean;
}

/**
 * The project's aggregate balances with its Earn receipt tokens valued, as the Overview and
 * Payments show them: one read of the project's positions, made only while some held token has
 * no price.
 *
 * @param balances - The project's aggregate balances.
 * @param wallets - The project's custody wallets, whose addresses tell positions apart.
 * @returns The valued balances, and whether their first valuation is still reading.
 */
export function useProjectValuedBalances(
  balances: readonly CustodyWalletTokenBalance[],
  wallets: readonly Pick<PaymentsDashboardWallet, "id" | "publicKey">[]
): ValuedBalances {
  const { holdings, pending } = useProjectEarnHoldingsRead(balances, wallets);
  return { balances: withReceiptHoldingValues(balances, holdings), valuing: pending };
}

/**
 * One custody wallet's balances with its Earn receipt tokens valued, as its card on Wallets
 * shows them and its own Overview does: the wallet's positions, read only while it holds a
 * token with no price, through the key the wallet's page reads.
 *
 * @param custodyWalletId - The custody wallet's id (`cwlt_…`), which Earn positions name.
 * @param balances - The wallet's balances.
 * @returns The valued balances, and whether their first valuation is still reading.
 */
export function useWalletValuedBalances(
  custodyWalletId: string,
  balances: readonly CustodyWalletTokenBalance[],
  quotes: ReadonlyMap<string, number> = NO_QUOTES
): ValuedBalances {
  const projectId = useEarnOpenProjectId();
  const unpricedMints = unpricedMintsSignature(balances);
  const { holdings, pending, revalidate } = useEarnHoldingsRead(
    projectId && unpricedMints ? earnQueryKeys.walletHoldings(projectId, custodyWalletId) : null,
    () => readWalletPositions(projectId, custodyWalletId),
    receiptHoldingsFromPositions,
    balances
  );
  // The key is the wallet's, shared with its page, so a new receipt token (a first deposit into
  // another strategy) does not change it: read again when the unpriced tokens change, as the
  // project's read does through its key.
  const readFor = useRef(unpricedMints);
  useEffect(() => {
    const previous = readFor.current;
    readFor.current = unpricedMints;
    if (previous !== "" && unpricedMints !== "" && previous !== unpricedMints) void revalidate();
  }, [unpricedMints, revalidate]);
  return { balances: withReceiptHoldingValues(balances, holdings, quotes), valuing: pending };
}

/**
 * Market prices by mint from balances read together (every wallet's, in one read), so a wallet
 * that deposited all of a token can value its receipt tokens at the quote another wallet's row
 * carries, as the project's aggregate does.
 *
 * @param balancesByWallet - Each wallet's balances from the one read.
 * @returns Each priced mint mapped to its quoted USD price.
 */
export function marketQuotes(
  balancesByWallet: Readonly<Record<string, readonly CustodyWalletTokenBalance[]>> | undefined
): ReadonlyMap<string, number> {
  const quotes = new Map<string, number>();
  for (const balances of Object.values(balancesByWallet ?? {})) {
    for (const balance of balances) {
      if (typeof balance.usdPrice === "number" && Number.isFinite(balance.usdPrice)) {
        quotes.set(balance.mint, balance.usdPrice);
      }
    }
  }
  return quotes;
}

/**
 * Whether a held token with no price has no holding that values it at its current shares: a
 * new receipt token, or a top-up whose share count the holdings have not read yet.
 */
function valuesShortOf(
  balances: readonly CustodyWalletTokenBalance[] | undefined,
  holdings: ReadonlyMap<string, EarnReceiptHolding>
): boolean {
  return (balances ?? []).some(
    (balance) =>
      isHeldBalance(balance) &&
      resolveUsdBalanceValue(balance) === null &&
      receiptHoldingValue(holdings.get(balance.mint), balance.uiAmount) === undefined
  );
}

/** Whether anything held has no price, so a valuation (receipt tokens) may still add to it. */
export function hasUnpricedHoldings(balances: readonly CustodyWalletTokenBalance[]): boolean {
  return unpricedMintsSignature(balances) !== "";
}

/** The held tokens with no price, sorted and joined: empty when every holding is priced. */
function unpricedMintsSignature(balances: readonly CustodyWalletTokenBalance[]): string {
  return [
    ...new Set(
      balances
        .filter((balance) => isHeldBalance(balance) && resolveUsdBalanceValue(balance) === null)
        .map((balance) => balance.mint)
    ),
  ]
    .sort()
    .join(",");
}

interface EarnHoldingsRead {
  holdings: ReadonlyMap<string, EarnReceiptHolding>;
  /** A read is keyed and has neither answered nor failed yet. */
  pending: boolean;
  /** Reads the holdings again; resolves when that read settles. */
  revalidate: () => Promise<void>;
}

function useEarnHoldings(
  key: Parameters<typeof useEarnHoldingsRead>[0],
  read: () => Promise<EarnCorePosition[]>,
  toHoldings: (positions: EarnCorePosition[]) => ReadonlyMap<string, EarnReceiptHolding>,
  balances: readonly CustodyWalletTokenBalance[] | undefined
): ReadonlyMap<string, EarnReceiptHolding> {
  return useEarnHoldingsRead(key, read, toHoldings, balances).holdings;
}

function useEarnHoldingsRead(
  key:
    | ReturnType<typeof earnQueryKeys.walletHoldings>
    | ReturnType<typeof earnQueryKeys.projectHoldings>
    | null,
  read: () => Promise<EarnCorePosition[]>,
  toHoldings: (positions: EarnCorePosition[]) => ReadonlyMap<string, EarnReceiptHolding>,
  balances: readonly CustodyWalletTokenBalance[] | undefined
): EarnHoldingsRead {
  const [failed, setFailed] = useState(false);
  const { data, error, isValidating, mutate } = useSWR(key, read, {
    // Off while reads succeed: a share change reads again instead. After a failed read,
    // coming back to the tab tries again, so a value lost to an outage returns.
    revalidateOnFocus: failed,
    shouldRetryOnError: false,
    // The dashboard keeps the last key's data while a new key reads; here that is another set
    // of mints' valuation, which would let a short total show while the new set reads.
    keepPreviousData: false,
  });
  // Kept in step during render, so the next render passes SWR the focus option for this state.
  if (failed !== (error !== undefined)) setFailed(error !== undefined);
  const positions = key === null ? undefined : data;
  const cachedHoldings = useMemo(
    () => (positions ? toHoldings(positions) : NO_HOLDINGS),
    [positions, toHoldings]
  );
  // SWR keeps the last data through a failed refresh: a valuation it can no longer vouch for
  // stays out of the total, as when Earn is off. The kept data still watches the balances, so
  // a later share change reads again and the value comes back.
  const holdings = error ? NO_HOLDINGS : cachedHoldings;
  const stale = staleSignature(
    holdingsWatch(balances, positions, error !== undefined),
    balances ?? [],
    cachedHoldings
  );
  const revalidate = useCallback(async () => {
    await mutate();
  }, [mutate]);
  // The stale signature the last re-read answered for. State, not a ref, so the render that first
  // sees a new mismatch already holds the total, before the effect starts its read.
  const [revalidatedFor, setRevalidatedFor] = useState("");
  useEffect(() => {
    if (stale === revalidatedFor) return;
    setRevalidatedFor(stale);
    // A first failure records the balances it failed on; only a later change reads again.
    if (stale === "" || (revalidatedFor === "" && stale.startsWith(UNREAD_SIGNATURE))) return;
    void mutate();
  }, [stale, revalidatedFor, mutate]);
  // A mismatch no read has answered yet; one a read answered and left unmatched (shares in a
  // pending withdrawal) stops holding once that read lands.
  const rereadDue = stale !== "" && stale !== revalidatedFor;
  return {
    holdings,
    // Also while a read is due or on its way for a token the holdings do not value at its
    // current shares (a new receipt token, or a top-up), so the total never shows short of it.
    pending:
      key !== null &&
      error === undefined &&
      (data === undefined ||
        ((rereadDue || isValidating) && valuesShortOf(balances, cachedHoldings))),
    revalidate,
  };
}
