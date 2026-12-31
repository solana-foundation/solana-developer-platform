import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import {
  decimalScale,
  formatDecimalAmount,
  isDecimalString,
  parseDecimalAmount,
} from "@sdp/solana/amount";
import { type EarnVaultPositionIntermediate, isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import { isWellKnownUsdStableMint, type SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  compareUnsignedDecimals,
  sumDecimalStrings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import {
  type EarnDepositFundingStrategy,
  earnDepositFundingMints,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import type { EarnPendingExit } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import { earnStrategyReferenceKey } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import type { EarnUnit } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-unit";
import {
  type EarnVaultTotal,
  totalEarnVaultHoldings,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";
import { isIntlDecimalLiteral } from "@/lib/token-amount-format";

/**
 * Portfolio-level allocation for the Strategies summary (PRO-1723): available
 * cash in custody wallets, the part of it a deposit can start from, and value
 * deployed into vault positions the project's shelf still lists.
 *
 * ONE function computes every figure the page renders from these reads: both
 * totals and the set of holdings no position records. That is deliberate:
 * every bug found in review here was two surfaces computing the same thing
 * differently, so the surfaces now read from a single result rather than being
 * kept in agreement by convention and tests.
 *
 * Unavailability is poisonous by design. One unreadable wallet balance, one
 * unhydratable position, or a share-mint vocabulary that cannot be certified
 * makes the affected figure `undefined`, never `0` and never a fabricated
 * share.
 */

/** The slice of a funding wallet the allocation reads. */
export interface HoldingsAllocationWallet {
  id: string;
  /**
   * The on-chain address. Load-bearing, not decoration: one wallet can appear
   * as SEVERAL custody rows (nothing constrains `public_key` to be unique), and
   * the balance read keys off the address, so every row carries the SAME
   * balances. Summing per row would count the same dollars once per row.
   */
  publicKey: string;
  balances?: readonly HoldingsAllocationBalance[];
}

export interface HoldingsAllocationBalance {
  mint: string;
  uiAmount: string;
  /**
   * The API's own price for this balance, `1` for anything it treats as
   * USD-stable. That includes SDP-ISSUED stablecoins, which a static catalogue
   * cannot know about, so this is the authority on what counts as cash.
   */
  usdPrice?: number;
}

/** The slice of a vault position the cash and coverage reads take. */
export interface HoldingsAllocationPosition {
  closedAt: string | null;
  custodyWalletId: string;
  shareMint: string;
  shares?: string;
  tokenMint: string;
  tokenValue?: string;
  parIntermediate?: Pick<EarnVaultPositionIntermediate, "mint" | "amount" | "tokenValue">;
  /** What its withdrawals have pending with their provider. */
  pendingExit?: EarnPendingExit | null;
}

/**
 * What the page can currently say about vault share mints.
 *
 * Two facts, bundled so a caller cannot pass one without the other: WHICH
 * mints are known, and whether that knowledge is COMPLETE. They answer
 * different questions. Reading a balance as shares only needs the mint to be
 * known; certifying a deployed total needs the vocabulary to be complete,
 * because for a holding with no position row the strategy catalogue is the
 * only witness that the token is a receipt at all.
 *
 * `complete` certifies the CLIENT's copy is whole: the read succeeded, is not
 * stale, and every row named its share mint. It cannot certify the SERVER's.
 * Discovery applies the Earn shelf and delisting hard-deletes the row,
 * so a vault can hold money the catalogue never mentions. That residual is
 * PRO-1741, which is why `complete` is a floor on trust rather than a proof.
 */
export interface VaultShareMintVocabulary {
  known: ReadonlySet<string>;
  complete: boolean;
}

/**
 * A position is open while it is not closed and its holding is not provably
 * empty: shares and any par intermediate both zero, by the rule the API's
 * close-out uses. A withdrawal pending with its provider keeps it open, since
 * nothing is paid yet. Shared with the Active-positions table so the summary
 * and the rows beneath it always describe the same set.
 */
export function isOpenVaultPosition(
  position: Pick<
    HoldingsAllocationPosition,
    "closedAt" | "shares" | "parIntermediate" | "pendingExit"
  >
): boolean {
  return (
    position.closedAt === null &&
    (position.pendingExit != null ||
      position.shares === undefined ||
      !isEarnVaultHoldingEmpty({
        shares: position.shares,
        parIntermediate: position.parIntermediate,
      }))
  );
}

/**
 * Whether any position has a withdrawal pending with its provider. The API's totals leave out a
 * position whose every share is there, so net principal and earnings wait until it is paid.
 *
 * @param positions - The positions a figure counts, undefined while unread.
 * @returns Whether the figure would leave some of them out.
 */
export function hasPendingExit(
  positions: readonly Pick<HoldingsAllocationPosition, "pendingExit">[] | undefined
): boolean {
  return positions?.some(({ pendingExit }) => pendingExit != null) ?? false;
}

/**
 * Whether all a position has left is a withdrawal whose provider sets the amount when it pays:
 * no one can state its value until then, and a zero would say the money is gone.
 *
 * @param position - The position's units, and what its withdrawals have pending.
 * @returns Whether its value waits for the payout.
 */
export function awaitsPayoutAmount({
  parIntermediate,
  pendingExit,
  shares,
}: Pick<HoldingsAllocationPosition, "shares" | "parIntermediate" | "pendingExit">): boolean {
  return (
    pendingExit != null &&
    pendingExit.tokenValue === undefined &&
    shares !== undefined &&
    isEarnVaultHoldingEmpty({ shares, parIntermediate })
  );
}

/**
 * Why the deployed figure is absent, as a reader acts on it: a position or wallet read did not
 * come back (`unreadable`); they did, and the shelf that says which tokens are shares did not
 * (`shelfUnread`), where "a position value could not be read" would be false on a screen that is
 * listing those values, hydrated, in the table below; or a pending withdrawal's amount is known
 * only once its provider pays it (`awaitsPayout`).
 */
type DeployedAbsence = "unreadable" | "shelfUnread" | "awaitsPayout";

export interface HoldingsAllocation {
  /** USD-stable cash across wallets; undefined when any wallet read is unavailable. */
  availableCash: string | undefined;
  /**
   * Cash in the funding mints offered by this project's strategies.
   * Undefined when the cash or the shelf could not be read.
   */
  depositableCash: string | undefined;
  /**
   * Value of open vault positions the shelf lists ("In strategies"); undefined when one is unknown,
   * or when no one can say what the sum leaves out (`unrecordedShareMints`).
   */
  deployedValue: string | undefined;
  /** Set exactly when `deployedValue` is absent. */
  deployedAbsence: DeployedAbsence | undefined;
  /**
   * Open positions in strategies the project's shelf no longer lists: withdraw only, and left
   * out of every figure. Undefined while the shelf cannot say (`HoldingsShelfScope`).
   */
  offShelfPositionIds: ReadonlySet<string> | undefined;
  /**
   * Share mints the org demonstrably holds that no open position records, or
   * undefined when that cannot be determined. Anyone can send a wallet shares,
   * so they withhold nothing: the figures count what SDP recorded, and each
   * surface says where a wallet holds more.
   */
  unrecordedShareMints: ReadonlySet<string> | undefined;
}

/**
 * Is this balance a dollar of treasury cash?
 *
 * The static catalogue is not the authority. The API prices everything it
 * treats as USD-stable at exactly `1`, including SDP-issued stablecoins loaded
 * from `issued_tokens`, and returns no price at all for volatile or
 * unrecognized tokens. So `usdPrice` CLASSIFIES while the summed amount stays
 * the decimal string: no `Number` touches an amount.
 */
function isUsdStableBalance(balance: HoldingsAllocationBalance): boolean {
  return isWellKnownUsdStableMint(balance.mint) || balance.usdPrice === 1;
}

/**
 * The vault share mints one wallet holds, or `undefined` when its balances
 * could not be read.
 *
 * UNREADABLE IS NOT EMPTY, and that distinction is why this returns three
 * states rather than a list. An unread wallet may hold a receipt token with no
 * recorded position behind it, so reading it as "holds nothing" certifies a
 * total on the strength of a read that never happened.
 *
 * A provably-zero balance is not a holding: an emptied share account can
 * outlive the position it belonged to (this payload appends the SOL row at
 * zero, so a zero row is a shape the client must handle rather than an
 * upstream invariant to lean on), and counting one would say a fully exited
 * treasury still holds shares. Anything NOT provably zero counts, so an
 * unparseable amount reads as held: it is not evidence of an empty account.
 */
export function heldVaultShareMints(
  wallet: HoldingsAllocationWallet,
  vaultShareMints: ReadonlySet<string>
): string[] | undefined {
  if (wallet.balances === undefined) return undefined;
  const held: string[] = [];
  for (const balance of wallet.balances) {
    if (!vaultShareMints.has(balance.mint)) continue;
    if (compareUnsignedDecimals(balance.uiAmount, "0") === 0) continue;
    held.push(balance.mint);
  }
  return held;
}

/** Distinct on-chain wallets, keeping the first custody row that describes each. */
function walletsByPublicKey(
  wallets: readonly HoldingsAllocationWallet[]
): Map<string, HoldingsAllocationWallet> {
  const distinct = new Map<string, HoldingsAllocationWallet>();
  for (const wallet of wallets) {
    if (!distinct.has(wallet.publicKey)) distinct.set(wallet.publicKey, wallet);
  }
  return distinct;
}

/** `left - right` floored at zero, or undefined when either side is malformed. */
function subtractFloored(left: string, right: string): string | undefined {
  if (!isDecimalString(left) || !isDecimalString(right)) return undefined;
  const scale = Math.max(decimalScale(left), decimalScale(right));
  const difference = parseDecimalAmount(left, scale) - parseDecimalAmount(right, scale);
  return formatDecimalAmount(difference > 0n ? difference : 0n, scale);
}

/**
 * What one wallet's open positions hold as a par intermediate, summed per
 * mint. Undefined marks a malformed amount.
 */
function parIntermediateAmounts(
  open: readonly HoldingsAllocationPosition[]
): Map<string, string | undefined> {
  const byMint = new Map<string, string | undefined>();
  for (const { parIntermediate } of open) {
    if (parIntermediate === undefined) continue;
    const prior = byMint.has(parIntermediate.mint) ? byMint.get(parIntermediate.mint) : "0";
    byMint.set(
      parIntermediate.mint,
      prior === undefined ? undefined : sumDecimalStrings([prior, parIntermediate.amount])
    );
  }
  return byMint;
}

/** The cash mints a figure counts: every USD stablecoin, or only these. */
type CashMints = ReadonlySet<string> | "any";

/**
 * One wallet's USD-stable cash in the mints given. A par intermediate its OWN
 * open positions hold is already deployed value, so that amount comes off this
 * wallet's balance of the mint and nowhere else: the same mint in another
 * wallet is still cash. A balance short of the recorded amount (the two reads
 * landed at different moments) floors at zero rather than overstating cash.
 */
function walletStableCash(
  wallet: HoldingsAllocationWallet,
  parIntermediates: ReadonlyMap<string, string | undefined>,
  mints: CashMints
): string | undefined {
  if (wallet.balances === undefined) return undefined;
  const unmatched = new Map(parIntermediates);
  const amounts: string[] = [];
  for (const balance of wallet.balances) {
    if (!isUsdStableBalance(balance) || (mints !== "any" && !mints.has(balance.mint))) continue;
    if (!unmatched.has(balance.mint)) {
      amounts.push(balance.uiAmount);
      continue;
    }
    const held = unmatched.get(balance.mint);
    const free = held === undefined ? undefined : subtractFloored(balance.uiAmount, held);
    const rest = held === undefined ? undefined : subtractFloored(held, balance.uiAmount);
    // Without both amounts this wallet's cash is unknowable, not whole.
    if (free === undefined || rest === undefined) return undefined;
    amounts.push(free);
    unmatched.set(balance.mint, rest);
  }
  // No stable balances is a real zero; `sumDecimalStrings` reserves undefined
  // for a malformed amount, which is an unavailable read, not an empty one.
  return amounts.length === 0 ? "0" : sumDecimalStrings(amounts);
}

/** Portfolio cash: one line per distinct address, so a wallet with several rows counts once. */
function availableStableCash(
  wallets: readonly HoldingsAllocationWallet[] | undefined,
  openByPublicKey: OpenPositionsByPublicKey | undefined,
  mints: CashMints
): string | undefined {
  if (wallets === undefined) return undefined;
  const amounts: string[] = [];
  for (const wallet of walletsByPublicKey(wallets).values()) {
    const open = openByPublicKey?.get(wallet.publicKey) ?? [];
    const cash = walletStableCash(wallet, parIntermediateAmounts(open), mints);
    // One wallet whose balances could not be read makes the TOTAL unknowable.
    if (cash === undefined) return undefined;
    amounts.push(cash);
  }
  return amounts.length === 0 ? "0" : sumDecimalStrings(amounts);
}

interface HoldingsRateStrategy {
  currentApy?: string;
  provider: string;
  providerReference: string;
}

/** A position with the strategy it is in, as a strategy's figures read it. */
export interface HoldingsStrategyPosition extends HoldingsAllocationPosition {
  provider: string;
  providerReference: string;
}

/** A position as the summary reads it: in a strategy, by its own id. */
export interface HoldingsSummaryPosition extends HoldingsStrategyPosition {
  id: string;
}

/**
 * What the project's own shelf (discovery on its own cluster) says about its holdings: which
 * strategies it lists, and the mints a deposit into them can start from.
 */
export interface HoldingsShelfScope {
  /**
   * `earnStrategyReferenceKey` of every strategy the shelf lists, or undefined while it cannot
   * say: unread, failed, or empty. An empty answer cannot tell "nothing offered" from a catalogue
   * not synced yet, so it moves no holding off the shelf.
   */
  strategyKeys: ReadonlySet<string> | undefined;
  /** Funding mints offered by the deposit picker, or undefined while the shelf is unread. */
  depositMints: ReadonlySet<string> | undefined;
}

/**
 * The project's own shelf as the summaries read it.
 *
 * @param cluster - The project's cluster.
 * @param strategies - Its shelf, undefined while unread.
 * @param failed - Whether the latest read failed, which leaves any rows still held stale.
 * @returns What the shelf lists and what a deposit into it can start from.
 */
export function holdingsShelfScope(
  cluster: SolanaCluster,
  strategies: readonly (EarnDepositFundingStrategy & { providerReference: string })[] | undefined,
  failed: boolean
): HoldingsShelfScope {
  const read = failed ? undefined : strategies;
  const depositMints =
    read === undefined
      ? undefined
      : new Set(
          read
            .filter((strategy) => strategy.hostCluster === cluster)
            .flatMap(earnDepositFundingMints)
        );
  return {
    strategyKeys:
      read === undefined || read.length === 0
        ? undefined
        : new Set(
            read.map((strategy) =>
              earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
            )
          ),
    depositMints,
  };
}

/** The open positions whose strategy the shelf no longer lists, or undefined while unknown. */
function offShelfOpenPositionIds(
  positions: readonly HoldingsSummaryPosition[] | undefined,
  strategyKeys: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  if (positions === undefined || strategyKeys === undefined) return undefined;
  const ids = new Set<string>();
  for (const position of positions) {
    if (
      isOpenVaultPosition(position) &&
      !strategyKeys.has(earnStrategyReferenceKey(position.provider, position.providerReference))
    ) {
      ids.add(position.id);
    }
  }
  return ids;
}

/**
 * The positions the figures count: all but those off the shelf. The same array while nothing is,
 * so a memo over it holds.
 *
 * @param positions - The positions read.
 * @param offShelfPositionIds - The allocation's off-shelf partition, undefined while unknown.
 * @returns The positions "In strategies" and its rows sum.
 */
export function onShelfPositions<Position extends { id: string }>(
  positions: readonly Position[] | undefined,
  offShelfPositionIds: ReadonlySet<string> | undefined
): readonly Position[] | undefined {
  if (positions === undefined || !offShelfPositionIds?.size) return positions;
  return positions.filter(({ id }) => !offShelfPositionIds.has(id));
}

/**
 * Value-weighted APY across every open position. Missing values, rates, or
 * catalogue matches poison the estimate so a partial portfolio never looks complete.
 * What a withdrawal has pending earns no rate, so it neither weighs nor poisons.
 */
export function estimatedHoldingsApy({
  positions,
  strategies,
}: {
  positions: readonly Omit<HoldingsStrategyPosition, "custodyWalletId">[] | undefined;
  strategies: readonly HoldingsRateStrategy[] | undefined;
}): string | undefined {
  if (positions === undefined || strategies === undefined) return undefined;
  const open = positions.filter((position) =>
    isOpenVaultPosition({ ...position, pendingExit: null })
  );
  if (open.length === 0) return undefined;
  // A par intermediate earns no strategy rate this page can state, so it
  // poisons the estimate the way a missing rate does.
  if (open.some((position) => position.parIntermediate !== undefined)) return undefined;

  const strategyByReference = new Map(
    strategies.map((strategy) => [
      earnStrategyReferenceKey(strategy.provider, strategy.providerReference),
      strategy,
    ])
  );
  const values = open.map((position) => position.tokenValue);
  const rates = open.map(
    (position) =>
      strategyByReference.get(
        earnStrategyReferenceKey(position.provider, position.providerReference)
      )?.currentApy
  );
  if (
    values.some((value) => value === undefined || !isIntlDecimalLiteral(value)) ||
    rates.some((rate) => rate === undefined || !isIntlDecimalLiteral(rate))
  ) {
    return undefined;
  }

  const validValues = values as string[];
  const validRates = rates as string[];
  const valueScale = Math.max(...validValues.map(decimalScale));
  // Even whole-percent input rates can blend to fractional percentages.
  const rateScale = Math.max(4, ...validRates.map(decimalScale));
  let totalValue = 0n;
  let weightedRate = 0n;
  for (const [index, value] of validValues.entries()) {
    const valueUnits = parseDecimalAmount(value, valueScale);
    const rateUnits = parseDecimalAmount(validRates[index], rateScale);
    totalValue += valueUnits;
    weightedRate += valueUnits * rateUnits;
  }
  if (totalValue === 0n) return undefined;
  const rateUnits = (weightedRate * 2n + totalValue) / (2n * totalValue);
  return formatDecimalAmount(rateUnits, rateScale);
}

/**
 * Value deployed across the open positions given. No total when any open
 * position cannot be honestly valued in dollars.
 */
function deployedVaultTotal(
  positions: readonly HoldingsAllocationPosition[] | undefined
): EarnVaultTotal {
  const open = positions?.filter(isOpenVaultPosition);
  return open?.every(({ tokenMint }) => isWellKnownUsdStableMint(tokenMint))
    ? totalEarnVaultHoldings(open)
    : { kind: "unread" };
}

/** The unit shared by a strategy's open holdings, across all wallets or within one. */
export function strategyHoldingUnit(
  open: readonly HoldingsAllocationPosition[]
): EarnUnit | undefined {
  const [first] = open;
  if (!first) return undefined;
  if (open.every(({ tokenMint }) => tokenMint === first.tokenMint)) {
    return { mint: first.tokenMint };
  }
  return open.every(({ tokenMint }) => isWellKnownUsdStableMint(tokenMint)) ? "USD" : undefined;
}

/**
 * Whether a wallet is known to hold a strategy's shares with no position behind them.
 *
 * @param strategy - The strategy, with the share mint its positions issue when known.
 * @param unrecordedShareMints - The allocation's witness, undefined when unavailable.
 * @returns Whether what SDP recorded in the strategy leaves some shares out.
 */
export function hasUnrecordedShares(
  { shareMint }: { shareMint?: string },
  unrecordedShareMints: HoldingsAllocation["unrecordedShareMints"]
): boolean {
  return shareMint !== undefined && unrecordedShareMints?.has(shareMint) === true;
}

/** How many open positions a strategy has, and what they are worth or why that isn't stated. */
export type StrategyPositionValue = { readonly count: number } & (
  | { readonly kind: "none" }
  | { readonly kind: "known"; readonly value: string; readonly unit: EarnUnit }
  /** Every balance was read, and a withdrawal's amount is known only once its provider pays. */
  | { readonly kind: "awaitsPayout" }
  /** A balance or the witness could not be read, or the tokens held share no unit. */
  | { readonly kind: "unread" }
  /** No open position, but a wallet holds its shares: deposited outside SDP. */
  | { readonly kind: "unrecorded" }
);

/**
 * What a strategy's open positions are worth, the one rule Strategies, the record and the Markets
 * overview share. Only USD stablecoins can share a total across mints. It counts what SDP recorded,
 * as the summary does, and like it states nothing without the witness of what that leaves out.
 *
 * @param strategy - The strategy, with the share mint its positions issue when known.
 * @param positions - The positions read; only the strategy's open ones count.
 * @param unrecordedShareMints - The allocation's witness, undefined when unavailable.
 * @returns How many open positions it has, and their value or why it can't be stated.
 */
export function strategyPositionValue(
  strategy: { provider: string; providerReference: string; shareMint?: string },
  positions: readonly HoldingsStrategyPosition[] | undefined,
  unrecordedShareMints: ReadonlySet<string> | undefined
): StrategyPositionValue {
  const active = (positions ?? []).filter(
    (position) =>
      isOpenVaultPosition(position) &&
      earnStrategyReferenceKey(position.provider, position.providerReference) ===
        earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
  );
  const count = active.length;
  if (unrecordedShareMints === undefined) return { kind: "unread", count };
  if (count === 0) {
    return {
      kind: hasUnrecordedShares(strategy, unrecordedShareMints) ? "unrecorded" : "none",
      count,
    };
  }
  const total = totalEarnVaultHoldings(active);
  if (total.kind !== "known") return { ...total, count };
  const unit = strategyHoldingUnit(active);
  return unit === undefined ? { kind: "unread", count } : { ...total, count, unit };
}

type OpenPositionsByPublicKey = Map<string, HoldingsAllocationPosition[]>;

/**
 * Positions not yet closed, per on-chain wallet. One last read as empty is among them: a first
 * deposit's shares can reach its wallet before its position reads them.
 *
 * Grouped by ADDRESS rather than by custody row, because a position records
 * exactly one row id while the same wallet may appear as several. Grouping by
 * row would read a sibling row's shares as unrecorded forever.
 */
function openPositionsByPublicKey(
  wallets: readonly HoldingsAllocationWallet[],
  positions: readonly HoldingsAllocationPosition[]
): OpenPositionsByPublicKey {
  const publicKeyByWalletId = new Map(wallets.map((wallet) => [wallet.id, wallet.publicKey]));
  const grouped = new Map<string, HoldingsAllocationPosition[]>();
  for (const position of positions.filter(({ closedAt }) => closedAt === null)) {
    const publicKey = publicKeyByWalletId.get(position.custodyWalletId);
    // A position whose custody wallet is absent from the read is handled by the
    // observation check in the summary, not here.
    if (publicKey === undefined) continue;
    const forWallet = grouped.get(publicKey);
    if (forWallet) forWallet.push(position);
    else grouped.set(publicKey, [position]);
  }
  return grouped;
}

interface WalletCoverage {
  /** Undefined when the witness could not be built at all. */
  unrecordedShareMints: Set<string> | undefined;
  someWalletUnreadable: boolean;
}

/**
 * Walk the wallets once for the holdings no open position records, across the
 * portfolio, and whether any wallet's balances could not be read.
 */
function resolveWalletCoverage({
  recordedByPublicKey,
  shareMints,
  wallets,
}: {
  /** Undefined when the positions read failed. */
  recordedByPublicKey: OpenPositionsByPublicKey | undefined;
  shareMints: VaultShareMintVocabulary;
  wallets: readonly HoldingsAllocationWallet[] | undefined;
}): WalletCoverage {
  // No wallet inventory is the same failure as one unreadable wallet, a level
  // up: with no witness nothing can be certified. `[].every` would have
  // answered TRUE here, which is how a total once got certified with no
  // witness at all.
  if (wallets === undefined)
    return { unrecordedShareMints: undefined, someWalletUnreadable: false };

  let unrecordedShareMints: Set<string> | undefined =
    recordedByPublicKey === undefined || !shareMints.complete ? undefined : new Set<string>();
  let someWalletUnreadable = false;

  for (const wallet of wallets) {
    const held = heldVaultShareMints(wallet, shareMints.known);
    // A wallet we could not read leaves the whole set indeterminate.
    if (held === undefined) {
      unrecordedShareMints = undefined;
      someWalletUnreadable = true;
      continue;
    }
    const positions = recordedByPublicKey?.get(wallet.publicKey) ?? [];
    const recorded = new Set(positions.map((position) => position.shareMint));
    for (const mint of held) {
      if (!recorded.has(mint)) unrecordedShareMints?.add(mint);
    }
  }

  return { unrecordedShareMints, someWalletUnreadable };
}

/**
 * Every figure the summaries show, from one set of reads. A holding off the shelf still records
 * its shares and still holds its par intermediate, so it stays in the coverage witness and the
 * cash subtraction; it leaves only the deployed sum.
 */
export function summarizeHoldingsAllocation({
  positions,
  positionsAtWalletRead,
  positionsFailed = false,
  shareMints,
  shelf,
  wallets,
}: {
  positions: readonly HoldingsSummaryPosition[] | undefined;
  /** The positions when `wallets` were read, which record shares there though they closed since. */
  positionsAtWalletRead: readonly HoldingsSummaryPosition[];
  /** The positions are an earlier read's: listed where the shelf puts them, in no figure. */
  positionsFailed?: boolean;
  shareMints: VaultShareMintVocabulary;
  shelf: HoldingsShelfScope;
  wallets: readonly HoldingsAllocationWallet[] | undefined;
}): HoldingsAllocation {
  const counted = positionsFailed ? undefined : positions;
  const openByPublicKey =
    wallets === undefined || counted === undefined
      ? undefined
      : openPositionsByPublicKey(wallets, counted);
  const availableCash = availableStableCash(wallets, openByPublicKey, "any");
  const depositableCash =
    shelf.depositMints === undefined
      ? undefined
      : availableStableCash(wallets, openByPublicKey, shelf.depositMints);
  const { someWalletUnreadable, unrecordedShareMints } = resolveWalletCoverage({
    recordedByPublicKey:
      wallets === undefined || counted === undefined
        ? undefined
        : openPositionsByPublicKey(wallets, [...counted, ...positionsAtWalletRead]),
    shareMints,
    wallets,
  });
  const offShelfPositionIds = offShelfOpenPositionIds(positions, shelf.strategyKeys);

  // A holding no position records makes the recorded sum a floor, not a total. It shows only while
  // the witness lets `holdingsSummaryHints` say so.
  const witnessed = unrecordedShareMints !== undefined;
  const deployed = deployedVaultTotal(onShelfPositions(counted, offShelfPositionIds));
  const deployedValue = witnessed && deployed.kind === "known" ? deployed.value : undefined;

  const readFailed = counted === undefined || wallets === undefined || someWalletUnreadable;
  let deployedAbsence: DeployedAbsence | undefined;
  if (deployedValue === undefined) {
    // A witnessed total can still be absent when a position's value is unknown.
    if (witnessed && deployed.kind === "awaitsPayout") deployedAbsence = "awaitsPayout";
    else deployedAbsence = witnessed || readFailed ? "unreadable" : "shelfUnread";
  }
  return {
    availableCash,
    depositableCash,
    deployedValue,
    deployedAbsence,
    offShelfPositionIds,
    unrecordedShareMints,
  };
}

function deployedSummaryHint({
  deployedAbsence,
  unrecordedShareMints,
}: Pick<HoldingsAllocation, "deployedAbsence" | "unrecordedShareMints">) {
  switch (deployedAbsence) {
    case undefined:
      return unrecordedShareMints?.size
        ? ("DashboardMarkets.treasury.unrecordedSharesExcluded" as const)
        : undefined;
    case "unreadable":
      return "DashboardMarkets.treasury.summaryDeployedUnavailable" as const;
    case "shelfUnread":
      return "DashboardMarkets.treasury.summaryDepositCashPending" as const;
    case "awaitsPayout":
      return "DashboardMarkets.treasury.summaryDeployedAwaitsPayout" as const;
    default: {
      const exhaustive: never = deployedAbsence;
      throw new Error(`Unhandled deployed value absence: ${String(exhaustive)}`);
    }
  }
}

type EarnedSummary = Pick<
  EarnCorePositionSummary,
  "costBasisCoverage" | "totalsByStrategy" | "totalsByToken"
>;

/**
 * The strategy totals earned to date counts: every one the shelf lists, all of them while it is
 * unread. A strategy the shelf no longer lists stays out, as its holdings stay out of In strategies.
 */
function countedStrategyTotals(
  summary: EarnedSummary,
  strategyKeys: ReadonlySet<string> | undefined
) {
  if (strategyKeys === undefined) return summary.totalsByStrategy;
  return summary.totalsByStrategy.filter((strategy) =>
    strategyKeys.has(earnStrategyReferenceKey(strategy.provider, strategy.providerReference))
  );
}

/**
 * The token totals earned to date counts (`countedStrategyTotals`). The API builds each strategy's
 * totals from the same holdings as the token totals, so with nothing off the shelf these are the
 * token totals alone.
 */
function countedTokenTotals(summary: EarnedSummary, strategyKeys: ReadonlySet<string> | undefined) {
  const counted = countedStrategyTotals(summary, strategyKeys);
  return counted.length === summary.totalsByStrategy.length
    ? summary.totalsByToken
    : counted.flatMap((strategy) => strategy.totalsByToken);
}

/**
 * Combine authoritative per-token earnings only when all tokens are USD stablecoins, counting
 * only strategies the shelf lists (`countedTokenTotals`).
 *
 * @param summary - The API's position summary.
 * @param strategyKeys - The shelf's strategies (`HoldingsShelfScope`), undefined while unknown.
 * @returns The net return in dollars, or undefined while it cannot be stated.
 */
export function holdingsEarnedUsd(
  summary: EarnedSummary | undefined,
  strategyKeys: ReadonlySet<string> | undefined
): string | undefined {
  if (summary?.costBasisCoverage !== "complete") return undefined;
  const amounts: string[] = [];
  for (const { earned, tokenMint } of countedTokenTotals(summary, strategyKeys)) {
    if (earned === null || !isWellKnownUsdStableMint(tokenMint)) return undefined;
    amounts.push(earned);
  }
  return amounts.length === 0 ? "0" : sumSignedDecimalAmounts(amounts);
}

/**
 * Whether earned to date is on its way, so the reading shows as refreshing, not unavailable. The
 * API withholds `earned` for 30 seconds after a movement settles, and a total it withholds for
 * that alone still states its `costBasis` and `tokenValue`. The ledger states no `costBasis` for a
 * strategy while a movement in it is unsettled, so a null one waits where SDP moved money since
 * the read, and everywhere while a targeted read withholds the summary, since the last certified
 * one predates the movement behind it. A missing `tokenValue`, unknown coverage, a mint not valued
 * at par, or a null `costBasis` anywhere else is lasting.
 *
 * @returns True while every counted total withheld from `holdingsEarnedUsd` is only waiting.
 */
export function holdingsEarnedPending({
  summary,
  lastCertified,
  strategyKeys,
  movingStrategyKeys,
}: {
  /** The latest read's summary, undefined while a targeted read withholds it. */
  summary: EarnedSummary | undefined;
  /** The last summary a full read certified, while `summary` is withheld. */
  lastCertified?: EarnedSummary;
  /** The shelf's strategies (`HoldingsShelfScope`), undefined while unknown. */
  strategyKeys: ReadonlySet<string> | undefined;
  /** Strategies SDP moved money in since `summary` was read, by `earnStrategyReferenceKey`. */
  movingStrategyKeys?: ReadonlySet<string>;
}): boolean {
  const withheld = summary === undefined;
  const read = summary ?? lastCertified;
  if (read?.costBasisCoverage !== "complete") return false;
  // A withheld summary waits on the next full read even where the last one stated every figure.
  let pending = withheld;
  for (const strategy of countedStrategyTotals(read, strategyKeys)) {
    const moving =
      withheld ||
      movingStrategyKeys?.has(
        earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
      ) === true;
    for (const total of strategy.totalsByToken) {
      if (!isWellKnownUsdStableMint(total.tokenMint)) return false;
      if (total.earned !== null) continue;
      if (total.tokenValue === undefined || (total.costBasis === null && !moving)) return false;
      pending = true;
    }
  }
  return pending;
}

/**
 * What a summary's (i) says of a figure: why the deployed one is withheld (`DeployedAbsence`) or
 * what it leaves out, and what the cash one counts or why it is withheld. Strategies and the
 * Markets overview both state them by these keys.
 *
 * @param allocation - The summary's allocation.
 * @returns The deployed figure's hint, undefined while it shows and leaves nothing out, and the
 *   cash figure's.
 */
export function holdingsSummaryHints(
  allocation: Pick<HoldingsAllocation, "availableCash" | "deployedAbsence" | "unrecordedShareMints">
) {
  return {
    deployed: deployedSummaryHint(allocation),
    cash:
      allocation.availableCash === undefined
        ? ("DashboardMarkets.treasury.summaryCashUnavailable" as const)
        : ("DashboardMarkets.treasury.summaryCashCaption" as const),
  };
}
