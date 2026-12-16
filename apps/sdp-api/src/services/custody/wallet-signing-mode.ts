import {
  type CustodyProvider,
  type CustodyWalletPurpose,
  PRIVY_OWNER_ID_PATTERN,
  WALLET_SIGNING_MODES,
} from "@sdp/types/custody";
import { z } from "zod";
import { badRequest, conflict } from "@/lib/errors";

export const walletSigningFields = {
  signingMode: z.enum(WALLET_SIGNING_MODES).optional(),
  privyOwnerId: z.string().trim().regex(PRIVY_OWNER_ID_PATTERN).optional(),
};
export const walletSigningSchema = z.object(walletSigningFields);
export type WalletSigningSetup = z.infer<typeof walletSigningSchema>;

export function validateSigningSetup(
  provider: CustodyProvider,
  input: WalletSigningSetup,
  purpose: CustodyWalletPurpose
) {
  // Fireblocks decides per transaction using TAP. A wallet setting cannot guarantee review.
  if (input.signingMode !== undefined && provider !== "privy") {
    throw badRequest("Signing mode is available only for Privy connections");
  }
  const approval = input.signingMode === "approval_required";
  if (approval && purpose !== "transfer") {
    throw badRequest("Approval requires a Privy transfer wallet");
  }
  if ((provider === "privy" && approval) !== (input.privyOwnerId !== undefined)) {
    throw badRequest("Provide a Privy reviewer quorum ID only for approval-required Privy wallets");
  }
}

export function assertAutomatedWallet(wallet: Pick<WalletSigningSetup, "signingMode">) {
  if (wallet.signingMode === "approval_required") {
    throw conflict(
      "This wallet requires approval. Use an automated wallet for recurring payments."
    );
  }
}
