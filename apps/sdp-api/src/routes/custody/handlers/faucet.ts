import { address } from "@solana/kit";
import { getAuth } from "@/lib/auth";
import { notFound } from "@/lib/errors";
import { success } from "@/lib/response";
import { enforceRateLimit } from "@/middleware/rate-limit";
import type { ValidatedContext } from "@/middleware/validate";
import type { walletFaucetSchema, walletIdParamsSchema } from "@/routes/custody/schemas";
import {
  requestDevnetFaucetAirdrop,
  requestDevnetStablecoinDrip,
} from "@/services/custody/devnet-faucet";
import { findProjectOperationalWallet } from "./wallets";

/** One issuer drip per wallet and asset an hour: the issuers' own limits are per wallet too. */
const ISSUER_DRIP_WINDOW_MS = 60 * 60 * 1000;

export const requestWalletFaucet = async (
  c: ValidatedContext<{ param: typeof walletIdParamsSchema; json: typeof walletFaucetSchema }>
) => {
  const { walletId } = c.req.valid("param");
  const { asset } = c.req.valid("json");
  const wallet = await findProjectOperationalWallet(c, walletId, true);
  if (!wallet) {
    throw notFound("Wallet");
  }

  const walletAddress = address(wallet.publicKey);
  if (asset === "sol") {
    return success(c, await requestDevnetFaucetAirdrop(walletAddress));
  }

  await enforceRateLimit(
    c,
    `metered:wallet-faucet-drip:org:${getAuth(c).organizationId}:wallet:${walletAddress}:${asset}`,
    1,
    { failClosed: true, windowMs: ISSUER_DRIP_WINDOW_MS }
  );
  return success(
    c,
    await requestDevnetStablecoinDrip(walletAddress, asset, c.env.CIRCLE_FAUCET_API_KEY)
  );
};
