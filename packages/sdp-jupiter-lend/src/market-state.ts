import { getLendingProgram } from "@jup-ag/lend/earn";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_LIQUIDITY_PROGRAM_IDS,
} from "@sdp/types/jupiter-lend-programs";
import { getSysvarClockDecoder } from "@solana/sysvars";
import { type AccountInfo, type Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { getMintDecoder } from "@solana-program/token";
import type BN from "bn.js";
import { SdpJupiterLendError } from "./errors";
import type { LendingMarketState } from "./exchange-price";
import type { AdmittedMarket } from "./markets";

const LENDING_PROGRAM = new PublicKey(JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"]);
const LIQUIDITY_PROGRAM = new PublicKey(JUPITER_LEND_LIQUIDITY_PROGRAM_IDS["mainnet-beta"]);
// biome-ignore lint/security/noSecrets: public Solana program address
const REWARDS_PROGRAM = new PublicKey("jup7TthsMgcR9Y3L277b8Eo9uboVSmu1utkuXHNUKar");

type LendingProgram = ReturnType<typeof getLendingProgram>;
type LendingAccounts = LendingProgram["account"];
type LendingAccount<Name extends keyof LendingAccounts> = Awaited<
  ReturnType<LendingAccounts[Name]["fetch"]>
>;

let accountsCoder: LendingProgram["coder"]["accounts"] | undefined;

/** Decoding needs only the SDK's IDL, so every connection shares one coder. */
function decodeAccount<Name extends keyof LendingAccounts>(
  connection: Connection,
  name: Name,
  data: Buffer
): LendingAccount<Name> {
  accountsCoder ??= getLendingProgram({ connection, market: "main" }).coder.accounts;
  return accountsCoder.decode<LendingAccount<Name>>(name, data);
}

const integer = (value: BN | number) => BigInt(value.toString());

/**
 * Read everything a market is priced from in one request, so the accounts and
 * the cluster's clock are from the same slot.
 *
 * @param connection - The shared read connection.
 * @param market - The admitted market.
 * @param purpose - A deposit also checks the supply position it is credited to. A redemption never
 *   uses that account, so nothing in it can close an exit.
 * @returns The market's state in the programs' own units.
 */
export async function readMarketState(
  connection: Connection,
  market: AdmittedMarket,
  purpose: "deposit" | "redemption"
): Promise<LendingMarketState> {
  const [lendingInfo, reserveInfo, rewardsInfo, shareMint, clock, supplyInfo] =
    await connection.getMultipleAccountsInfo([
      market.lending,
      market.reserve,
      market.rewards,
      market.share,
      SYSVAR_CLOCK_PUBKEY,
      market.supply,
    ]);
  const mismatch = () =>
    new SdpJupiterLendError(
      "PROGRAM_MISMATCH",
      `Jupiter Lend returned accounting outside SDP's admitted ${market.symbol} market`
    );
  const decode = <Name extends keyof LendingAccounts>(
    name: Name,
    account: AccountInfo<Buffer> | null | undefined,
    program: PublicKey
  ) => {
    if (!account?.owner.equals(program)) throw mismatch();
    return decodeAccount(connection, name, account.data);
  };

  const lending = decode("lending", lendingInfo, LENDING_PROGRAM);
  const reserve = decode("tokenReserve", reserveInfo, LIQUIDITY_PROGRAM);
  const rewards = decode("lendingRewardsRateModel", rewardsInfo, REWARDS_PROGRAM);
  if (
    !lending.mint.equals(market.asset) ||
    !lending.fTokenMint.equals(market.share) ||
    lending.decimals !== market.decimals ||
    !reserve.mint.equals(market.asset) ||
    !rewards.mint.equals(market.asset) ||
    !shareMint ||
    !clock
  )
    throw mismatch();
  if (purpose === "deposit") {
    const supply = decode("userSupplyPosition", supplyInfo, LIQUIDITY_PROGRAM);
    if (
      !supply.mint.equals(market.asset) ||
      !supply.protocol.equals(market.lending) ||
      supply.withInterest !== 1
    )
      throw mismatch();
  }

  return {
    timestamp: getSysvarClockDecoder().decode(clock.data).unixTimestamp,
    shareSupply: getMintDecoder().decode(shareMint.data).supply,
    lending: {
      liquidityExchangePrice: integer(lending.liquidityExchangePrice),
      tokenExchangePrice: integer(lending.tokenExchangePrice),
      lastUpdateTimestamp: integer(lending.lastUpdateTimestamp),
    },
    reserve: {
      supplyExchangePrice: integer(reserve.supplyExchangePrice),
      borrowExchangePrice: integer(reserve.borrowExchangePrice),
      borrowRate: integer(reserve.borrowRate),
      feeOnInterest: integer(reserve.feeOnInterest),
      lastUtilization: integer(reserve.lastUtilization),
      lastUpdateTimestamp: integer(reserve.lastUpdateTimestamp),
      totalSupplyWithInterest: integer(reserve.totalSupplyWithInterest),
      totalSupplyInterestFree: integer(reserve.totalSupplyInterestFree),
      totalBorrowWithInterest: integer(reserve.totalBorrowWithInterest),
      totalBorrowInterestFree: integer(reserve.totalBorrowInterestFree),
    },
    rewards: {
      startTvl: integer(rewards.startTvl),
      startTime: integer(rewards.startTime),
      duration: integer(rewards.duration),
      yearlyReward: integer(rewards.yearlyReward),
      nextDuration: integer(rewards.nextDuration),
      nextRewardAmount: integer(rewards.nextRewardAmount),
    },
  };
}
