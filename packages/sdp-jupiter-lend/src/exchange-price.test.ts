import { describe, expect, it } from "vitest";
import {
  type ExchangePrices,
  exchangePricesAt,
  fewestMintedShares,
  LANDING_SECONDS,
  type LendingMarketState,
  PRICE_SCALE,
} from "./exchange-price";
import { DEPLOYED_PRICES } from "./exchange-price.fixtures";

const RUNS = 5_000;
/** The part of the landing window the blockhash itself allows: 150 blocks at 800 ms. */
const BLOCKHASH_SECONDS = 120n;

type RandomInteger = (lowest: bigint, highest: bigint) => bigint;

/** Random integers, the same on every run. */
function randomIntegers(seed: bigint): RandomInteger {
  let state = seed;
  const next = () => {
    state = BigInt.asUintN(64, state * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n);
    return state >> 11n;
  };
  return (lowest, highest) => lowest + (((next() << 53n) + next()) % (highest - lowest + 1n));
}

function randomMarket(between: RandomInteger): LendingMarketState {
  const timestamp = 1_798_675_200n;
  const supplyExchangePrice = between(PRICE_SCALE, 3n * PRICE_SCALE);
  const totalSupplyWithInterest = 10n ** between(9n, 16n);
  const rewardsStart = timestamp - between(-1_000n, 10_000_000n);
  return {
    timestamp,
    shareSupply: 10n ** between(9n, 16n),
    lending: {
      liquidityExchangePrice: supplyExchangePrice,
      tokenExchangePrice: between(PRICE_SCALE, 3n * PRICE_SCALE),
      lastUpdateTimestamp: timestamp - between(0n, 86_400n),
    },
    reserve: {
      supplyExchangePrice,
      borrowExchangePrice: between(PRICE_SCALE, 3n * PRICE_SCALE),
      borrowRate: between(0n, 10_000n),
      feeOnInterest: between(0n, 5_000n),
      lastUtilization: between(0n, 10_000n),
      lastUpdateTimestamp: timestamp - between(0n, 86_400n),
      totalSupplyWithInterest,
      totalSupplyInterestFree: (totalSupplyWithInterest * between(0n, 20_000n)) / 10_000n,
      totalBorrowWithInterest: (totalSupplyWithInterest * between(0n, 10_000n)) / 10_000n,
      totalBorrowInterestFree: (totalSupplyWithInterest * between(0n, 20_000n)) / 10_000n,
    },
    rewards: {
      startTvl: 0n,
      startTime: rewardsStart,
      duration: between(1n, 20_000_000n),
      yearlyReward: 10n ** between(6n, 15n),
      nextDuration: between(1n, 10_000_000n),
      nextRewardAmount: between(0n, 1n) * 10n ** between(6n, 14n),
    },
  };
}

/** Anyone else's update at `timestamp`: the programs store both prices and accrue from there. */
function updatedAt(state: LendingMarketState, timestamp: bigint): LendingMarketState {
  const { liquidity, share } = exchangePricesAt(state, timestamp);
  return {
    ...state,
    lending: {
      liquidityExchangePrice: liquidity,
      tokenExchangePrice: share,
      lastUpdateTimestamp: timestamp,
    },
    reserve: { ...state.reserve, supplyExchangePrice: liquidity, lastUpdateTimestamp: timestamp },
  };
}

/** The prices a transaction meets after up to three updates by others, at an unchanged rate. */
function pricesAfterUpdates(
  state: LendingMarketState,
  landing: bigint,
  between: RandomInteger
): ExchangePrices {
  let market = state;
  let last = state.timestamp;
  for (let left = between(0n, 3n); left > 0n; left -= 1n) {
    last = between(last, landing);
    market = updatedAt(market, last);
  }
  return exchangePricesAt(market, landing);
}

/** What lending `execute_deposit` mints at these prices. */
function mintedShares(amount: bigint, { liquidity, share }: ExchangePrices): bigint {
  const raw = (amount * PRICE_SCALE) / liquidity;
  const credited = (raw * liquidity) / PRICE_SCALE;
  return (credited * PRICE_SCALE) / share;
}

describe("exchangePricesAt", () => {
  it.each(DEPLOYED_PRICES)("matches the deployed programs: $covers", ({ state, prices }) => {
    expect(exchangePricesAt(state, state.timestamp)).toEqual(prices);
  });

  it("never prices a share lower later, whoever updates the market in between", () => {
    const between = randomIntegers(1n);
    for (let run = 0; run < RUNS; run += 1) {
      const state = randomMarket(between);
      const later = pricesAfterUpdates(state, state.timestamp + between(0n, 86_400n), between);
      expect(later.share, `run ${run}`).toBeGreaterThanOrEqual(
        exchangePricesAt(state, state.timestamp).share
      );
    }
  });
});

describe("fewestMintedShares", () => {
  it("never exceeds what a deposit mints at any second it can land", () => {
    const between = randomIntegers(2n);
    for (let run = 0; run < RUNS; run += 1) {
      const state = randomMarket(between);
      const amount = between(10n, 10n ** between(2n, 17n));
      const last = exchangePricesAt(state, state.timestamp + LANDING_SECONDS);
      const quoted = fewestMintedShares(amount, last);
      const landing = state.timestamp + between(0n, LANDING_SECONDS);
      const minted = mintedShares(amount, exchangePricesAt(state, landing));
      expect(minted, `run ${run}`).toBeGreaterThanOrEqual(quoted);
      // The bound costs the two floors, never more: four atoms at most below a price of 3.
      expect(mintedShares(amount, last) - quoted, `run ${run}`).toBeLessThanOrEqual(4n);
    }
  });

  it("holds when others update the market before the deposit lands", () => {
    const between = randomIntegers(3n);
    for (let run = 0; run < RUNS; run += 1) {
      const state = randomMarket(between);
      const amount = between(10n, 10n ** between(2n, 17n));
      const quoted = fewestMintedShares(
        amount,
        exchangePricesAt(state, state.timestamp + LANDING_SECONDS)
      );
      const landing = state.timestamp + between(0n, BLOCKHASH_SECONDS);
      const minted = mintedShares(amount, pricesAfterUpdates(state, landing, between));
      expect(minted, `run ${run}`).toBeGreaterThanOrEqual(quoted);
    }
  });
});
