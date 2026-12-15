import { lendingPda, lendingRewardRateModelPda, liquidityPda } from "@jup-ag/lend";
import { JUPITER_LEND_MARKETS } from "@sdp/types/jupiter-lend-programs";
import { PublicKey } from "@solana/web3.js";

/**
 * The admitted Jupiter Lend markets with every key the package derives from
 * them, including the accounts required for one consistent deposit quote.
 */
export const LENDING_MARKETS = JUPITER_LEND_MARKETS.map((market) => {
  const asset = new PublicKey(market.assetMint);
  const lending = lendingPda.getLending(asset, "main");
  return {
    ...market,
    asset,
    share: new PublicKey(market.shareMint),
    derivedShare: lendingPda.getLendingToken(asset, "main"),
    lending,
    reserve: liquidityPda.getReserve(asset, "main"),
    supply: liquidityPda.getUserSupplyPosition(asset, lending, "main"),
    rewards: lendingRewardRateModelPda.getLendingRewardsRateModel(asset, "main"),
  };
});
export type AdmittedMarket = (typeof LENDING_MARKETS)[number];
