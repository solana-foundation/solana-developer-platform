/**
 * Jupiter Lend's exchange prices in the programs' own integer math. Any other
 * arithmetic can quote more than a deposit mints or a redemption pays.
 *
 * Ported from Instadapp/fluid-solana-programs at 626b177f:
 * - liquidity `state/token_reserve.rs`: `calculate_exchange_prices`
 * - lending `utils/helpers.rs`: `calculate_new_token_exchange_price`
 * - lendingRewardRateModel `state/state.rs`: `get_rate`
 *
 * Jupiter redeployed all three on 2026-10-06 without newer public source. The
 * deployed Liquidity program differs in one step, marked in `liquidityPriceAt`.
 * `exchange-price.test.ts` holds answers recorded from the deployed programs.
 */

/** Fixed-point scale of both exchange prices. */
export const PRICE_SCALE = 10n ** 12n;
const RETURN_SCALE = 10n ** 14n;
const YIELD_SCALE = 10n ** 17n;
const BASIS_POINTS = 10_000n;
const SECONDS_PER_YEAR = 31_536_000n;
const MAX_REWARDS_RATE = 50n * PRICE_SCALE;

/**
 * How long after its quote a transaction can still land: up to 20 s to prepare
 * it, then the 150 blocks its blockhash lives, at up to 800 ms each. They took
 * about 220 ms on mainnet in December 2026. A deposit that lands even later
 * fails its own minimum and moves nothing.
 */
export const LANDING_SECONDS = 140n;

/**
 * How long after it is read Max can still be quoted. People read a Max, then
 * take minutes to send it, while the price keeps growing.
 */
export const MAX_READ_SECONDS = 600n;

/** What a market's exchange prices depend on, read at one slot. */
export interface LendingMarketState {
  /** The cluster's clock at that slot, in Unix seconds. */
  readonly timestamp: bigint;
  readonly shareSupply: bigint;
  readonly lending: {
    readonly liquidityExchangePrice: bigint;
    readonly tokenExchangePrice: bigint;
    readonly lastUpdateTimestamp: bigint;
  };
  readonly reserve: {
    readonly supplyExchangePrice: bigint;
    readonly borrowExchangePrice: bigint;
    readonly borrowRate: bigint;
    readonly feeOnInterest: bigint;
    readonly lastUtilization: bigint;
    readonly lastUpdateTimestamp: bigint;
    readonly totalSupplyWithInterest: bigint;
    readonly totalSupplyInterestFree: bigint;
    readonly totalBorrowWithInterest: bigint;
    readonly totalBorrowInterestFree: bigint;
  };
  readonly rewards: {
    readonly startTvl: bigint;
    readonly startTime: bigint;
    readonly duration: bigint;
    readonly yearlyReward: bigint;
    readonly nextDuration: bigint;
    readonly nextRewardAmount: bigint;
  };
}

/** Both prices at one second. Neither ever falls. */
export interface ExchangePrices {
  /** Assets per raw unit supplied to Liquidity. */
  readonly liquidity: bigint;
  /** Assets per share. */
  readonly share: bigint;
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/** The smaller total over the larger, in basis points. */
function interestRatio(withInterest: bigint, interestFree: bigint): bigint {
  const [smaller, larger] =
    withInterest < interestFree ? [withInterest, interestFree] : [interestFree, withInterest];
  return larger === 0n ? 0n : (smaller * BASIS_POINTS) / larger;
}

function liquidityPriceAt(reserve: LendingMarketState["reserve"], timestamp: bigint): bigint {
  const price = reserve.supplyExchangePrice;
  if (reserve.totalSupplyWithInterest === 0n || reserve.totalBorrowWithInterest === 0n)
    return price;

  // The public source compares these totals in raw units. The deployed program
  // compares token amounts, with the supply rounded up and the borrow down.
  const supplied = ceilDiv(reserve.totalSupplyWithInterest * price, PRICE_SCALE);
  const borrowed = (reserve.totalBorrowWithInterest * reserve.borrowExchangePrice) / PRICE_SCALE;
  const supplyRatio = interestRatio(supplied, reserve.totalSupplyInterestFree);
  const borrowRatio = interestRatio(borrowed, reserve.totalBorrowInterestFree);

  // Interest-free supply earns nothing, so the rest earns its part too.
  const suppliedLess = supplied < reserve.totalSupplyInterestFree;
  if (suppliedLess && supplyRatio === 0n) return price;
  const earned = suppliedLess
    ? (reserve.lastUtilization * (YIELD_SCALE + (YIELD_SCALE * BASIS_POINTS) / supplyRatio)) /
      BASIS_POINTS
    : (reserve.lastUtilization * YIELD_SCALE * (BASIS_POINTS + supplyRatio)) / BASIS_POINTS ** 2n;
  const smallerPart = (borrowRatio * YIELD_SCALE) / (BASIS_POINTS + borrowRatio);
  const paying =
    borrowed < reserve.totalBorrowInterestFree ? smallerPart : YIELD_SCALE - smallerPart;
  const yielding = (((earned * paying) / YIELD_SCALE) * BASIS_POINTS) / YIELD_SCALE;

  const rate = reserve.borrowRate * yielding * (BASIS_POINTS - reserve.feeOnInterest);
  const elapsed = timestamp - reserve.lastUpdateTimestamp;
  return price + (price * rate * elapsed) / (SECONDS_PER_YEAR * BASIS_POINTS) / BASIS_POINTS ** 2n;
}

/** Rewards since the lending account's last update, over the assets that earn them. */
function rewardsReturn(state: LendingMarketState, timestamp: bigint): bigint {
  const { lending, rewards } = state;
  const assets = (lending.tokenExchangePrice * state.shareSupply) / PRICE_SCALE;
  if (rewards.startTime === 0n || assets < rewards.startTvl) return 0n;

  const paid = (yearlyReward: bigint, start: bigint, end: bigint) => {
    const from = lending.lastUpdateTimestamp > start ? lending.lastUpdateTimestamp : start;
    const to = timestamp < end ? timestamp : end;
    if (to <= from) return 0n;
    let rate = (yearlyReward * RETURN_SCALE) / assets;
    if (rate > MAX_REWARDS_RATE) rate = MAX_REWARDS_RATE;
    return (rate * (to - from)) / SECONDS_PER_YEAR;
  };
  const end = rewards.startTime + rewards.duration;
  const current = paid(rewards.yearlyReward, rewards.startTime, end);
  if (rewards.nextRewardAmount === 0n) return current;
  const nextYearlyReward = (rewards.nextRewardAmount * SECONDS_PER_YEAR) / rewards.nextDuration;
  return current + paid(nextYearlyReward, end, end + rewards.nextDuration);
}

/**
 * The prices the programs would use at `timestamp` if nobody touched the market
 * in between.
 *
 * @param state - The market's accounts and clock at one slot.
 * @param timestamp - The second to price, never before `state.timestamp`.
 * @returns Both exchange prices, to the last digit.
 */
export function exchangePricesAt(state: LendingMarketState, timestamp: bigint): ExchangePrices {
  const { liquidityExchangePrice, tokenExchangePrice } = state.lending;
  const liquidity = liquidityPriceAt(state.reserve, timestamp);
  const interest = ((liquidity - liquidityExchangePrice) * RETURN_SCALE) / liquidityExchangePrice;
  const growth = rewardsReturn(state, timestamp) + interest;
  return {
    liquidity,
    share: tokenExchangePrice + (tokenExchangePrice * growth) / RETURN_SCALE,
  };
}

/**
 * The fewest shares a deposit mints at any prices up to `highest`.
 *
 * Liquidity floors the deposit to raw units, and Earn floors those back to
 * assets. Each new price changes what the two floors take, from nothing to a
 * raw unit's worth rounded up, so this always takes off the most.
 *
 * @param amount - The deposit, in asset atoms.
 * @param highest - The prices at the last second the deposit can land.
 * @returns Share atoms. Zero or less when the rounding can take the whole deposit.
 */
export function fewestMintedShares(amount: bigint, highest: ExchangePrices): bigint {
  const rounding = ceilDiv(highest.liquidity - 1n, PRICE_SCALE);
  return ((amount - rounding) * PRICE_SCALE) / highest.share;
}
