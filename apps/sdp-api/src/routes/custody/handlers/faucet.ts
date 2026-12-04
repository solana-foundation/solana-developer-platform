import { address } from "@solana/kit";
import { getAuth } from "@/lib/auth";
import { AppError, notFound, rateLimited, serviceUnavailable } from "@/lib/errors";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import type { walletFaucetSchema, walletIdParamsSchema } from "@/routes/custody/schemas";
import {
  ISSUER_FAUCET_TIMEOUT_REASON,
  requestDevnetFaucetAirdrop,
  requestDevnetStablecoinDrip,
} from "@/services/custody/devnet-faucet";
import { findProjectOperationalWallet } from "./wallets";

/** One issuer drip per wallet and asset an hour: the issuers' own limits are per wallet too. */
const ISSUER_DRIP_CLAIM_TTL_SECONDS = 60 * 60;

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

  // The claim is taken before the issuer call, so two presses cannot both reach it, and given
  // back when the issuer surely sent nothing: only a sent drip, or one that may have been (a
  // timeout), spends the hour.
  const kv = c.var.kv?.rateLimits;
  if (!kv) throw serviceUnavailable("Rate limiting is unavailable; request refused");
  const claimKey = `faucet-drip:org:${getAuth(c).organizationId}:wallet:${walletAddress}:${asset}`;
  const claim = crypto.randomUUID();
  const claimed = await kv
    .compareAndSet(claimKey, null, claim, { expirationTtl: ISSUER_DRIP_CLAIM_TTL_SECONDS })
    .catch(() => {
      throw serviceUnavailable("Rate limiting is unavailable; request refused");
    });
  if (!claimed) {
    throw rateLimited(
      "This wallet already asked for this token in the last hour. Try again later."
    );
  }

  try {
    return success(
      c,
      await requestDevnetStablecoinDrip(walletAddress, asset, c.env.CIRCLE_FAUCET_API_KEY)
    );
  } catch (error) {
    if (!(error instanceof AppError && error.details?.reason === ISSUER_FAUCET_TIMEOUT_REASON)) {
      await kv.compareAndDelete(claimKey, claim).catch(() => undefined);
    }
    throw error;
  }
};
