import type { Address, TransactionSigner } from "@solana/kit";

export interface SigningPort {
  readonly providerId: string;
  getTransactionSigner(walletId?: string, walletPublicKey?: Address): Promise<TransactionSigner>;
}

export class SigningError extends Error {
  constructor(
    message: string,
    public readonly code: SigningErrorCode,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = "SigningError";
  }
}

export type SigningErrorCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "WALLET_NOT_FOUND"
  | "INVALID_REQUEST"
  | "NETWORK_ERROR"
  | "ALREADY_INITIALIZED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PROVIDER_CREDENTIAL_INVALID"
  /** The custody provider declined this signing call because of its policy. */
  | "POLICY_REFUSED";
