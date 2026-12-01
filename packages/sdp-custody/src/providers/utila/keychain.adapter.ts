import { createUtilaSigner } from "@solana/keychain-utila";
import type {
  Address,
  MessagePartialSigner,
  TransactionPartialSigner,
  TransactionSigner,
} from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { denormalizeUtilaWalletId } from "#/provider-wallet-ids";
import { BaseKeychainAdapter } from "#/providers/base-keychain.adapter";
import { SigningError } from "#/signing";
import type { KeychainUtilaConfig } from "./keychain-config";

type UtilaSigner = TransactionPartialSigner & MessagePartialSigner;

export class KeychainUtilaAdapter extends BaseKeychainAdapter {
  readonly providerId = "utila";

  private readonly config: KeychainUtilaConfig;
  private readonly signerByWalletId = new Map<string, Promise<UtilaSigner>>();

  constructor(config: KeychainUtilaConfig) {
    super();
    this.config = config;
  }

  async getTransactionSigner(
    walletId?: string,
    _walletPublicKey?: Address
  ): Promise<TransactionSigner> {
    return this.getUtilaSigner(walletId);
  }

  private getUtilaSigner(walletId?: string): Promise<UtilaSigner> {
    if (!walletId) {
      throw new SigningError("Utila wallet ID is required", "PROVIDER_NOT_CONFIGURED");
    }

    const cacheKey = walletId;
    const existing = this.signerByWalletId.get(cacheKey);
    if (existing) {
      return existing;
    }

    const created = createUtilaSigner({
      serviceAccountEmail: this.config.serviceAccountEmail,
      serviceAccountPrivateKeyPem: this.config.serviceAccountPrivateKeyPem,
      vaultId: this.config.vaultId,
      walletId: denormalizeUtilaWalletId(walletId),
      network: custodyClusterConfig().utila.network,
      pollIntervalMs: this.config.pollIntervalMs,
      maxPollAttempts: this.config.maxPollAttempts,
      designatedSigners: this.config.designatedSigners,
    }).catch((error: unknown) => {
      if (this.signerByWalletId.get(cacheKey) === created) {
        this.signerByWalletId.delete(cacheKey);
      }
      throw error;
    });

    this.signerByWalletId.set(cacheKey, created);
    return created;
  }
}
