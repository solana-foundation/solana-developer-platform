import type { Address, TransactionSigner } from "@solana/kit";
import type { SigningPort } from "#/signing";

export abstract class BaseKeychainAdapter implements SigningPort {
  abstract readonly providerId: string;

  abstract getTransactionSigner(
    walletId?: string,
    walletPublicKey?: Address
  ): Promise<TransactionSigner>;

  async getPublicKey(walletId?: string): Promise<Address> {
    const signer = await this.getTransactionSigner(walletId);
    return signer.address;
  }
}
