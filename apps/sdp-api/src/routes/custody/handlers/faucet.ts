import { address } from "@solana/kit";
import { AppError } from "@/lib/errors";
import { success } from "@/lib/response";
import type { ValidatedContext } from "@/middleware/validate";
import type { walletFaucetSchema, walletIdParamsSchema } from "@/routes/custody/schemas";
import {
  requestDevnetFaucetAirdrop,
  requestDevnetStablecoinDrip,
} from "@/services/custody/devnet-faucet";
import { findProjectOperationalWallet } from "./wallets";

export const requestWalletFaucet = async (
  c: ValidatedContext<{ param: typeof walletIdParamsSchema; json: typeof walletFaucetSchema }>
) => {
  const { walletId } = c.req.valid("param");
  const { asset } = c.req.valid("json");
  const wallet = await findProjectOperationalWallet(c, walletId, true);
  if (!wallet) {
    throw new AppError("NOT_FOUND", "Wallet not found");
  }

  const walletAddress = address(wallet.publicKey);
  return success(
    c,
    asset === "sol"
      ? await requestDevnetFaucetAirdrop(walletAddress)
      : await requestDevnetStablecoinDrip(walletAddress, asset, c.env.CIRCLE_FAUCET_API_KEY)
  );
};
