import { WALLET_FAUCET_FAILURE_REASONS } from "@sdp/types/custody";
import { address } from "@solana/kit";
import type { Context } from "hono";
import { getAuth } from "@/lib/auth";
import { AppError, notFound, rateLimited, serviceUnavailable } from "@/lib/errors";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import type { walletFaucetSchema, walletIdParamsSchema } from "@/routes/custody/schemas";
import { getLogger } from "@/runtime/logger";
import {
  assertDevnetScope,
  readRequestableFaucetAssets,
  requestDevnetFaucetAirdrop,
  requestDevnetStablecoinDrip,
} from "@/services/custody/devnet-faucet";
import type { Env } from "@/types/env";
import { findProjectOperationalWallet } from "./wallets";

/** One issuer drip per wallet and asset an hour: the issuers' own limits are per wallet too. */
const ISSUER_DRIP_CLAIM_TTL_SECONDS = 60 * 60;

/** `GET /internal/dashboard/wallets/faucet`: the assets the dialog can ask SDP for. */
export const getWalletFaucetAssets = (c: Context<{ Bindings: Env }>) =>
  success(c, readRequestableFaucetAssets());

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

  // A claim is spent only where a drip could be sent, so the cluster is checked first.
  assertDevnetScope();
  // The claim is taken before the issuer call, so two presses cannot both reach it, and given
  // back only when the issuer surely sent nothing; a drip whose fate is unknown spends the hour.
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
    return success(c, await requestDevnetStablecoinDrip(walletAddress, asset));
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === WALLET_FAUCET_FAILURE_REASONS.notSent
    ) {
      await kv.compareAndDelete(claimKey, claim).catch((releaseError: unknown) => {
        getLogger().warn(
          {
            event: "wallet_faucet_claim_release_failed",
            asset,
            error: releaseError instanceof Error ? releaseError.name : typeof releaseError,
          },
          "Could not give a refused drip's hour back"
        );
      });
    }
    throw error;
  }
};
