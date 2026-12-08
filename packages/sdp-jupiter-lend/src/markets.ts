import { lendingPda } from "@jup-ag/lend";
import { JUPITER_LEND_MARKETS } from "@sdp/types/jupiter-lend-programs";
import { PublicKey } from "@solana/web3.js";

/**
 * The admitted Jupiter Lend markets with every key the package derives from
 * them, resolved once and shared by every module: the asset and receipt mints
 * as `PublicKey`s, the receipt mint the lending PDA derives, and the lending
 * account PDA the getProgramAccounts shim answers with.
 */
export const LENDING_MARKETS = JUPITER_LEND_MARKETS.map((market) => {
  const asset = new PublicKey(market.assetMint);
  return {
    ...market,
    asset,
    share: new PublicKey(market.shareMint),
    derivedShare: lendingPda.getLendingToken(asset, "main"),
    lending: lendingPda.getLending(asset, "main"),
  };
});
export type AdmittedMarket = (typeof LENDING_MARKETS)[number];
