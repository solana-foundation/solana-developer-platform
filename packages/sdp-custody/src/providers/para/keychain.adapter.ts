import { ParaSigner } from "@solana/keychain-para";
import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { BaseKeychainAdapter } from "#/providers/base-keychain.adapter";
import type { KeychainParaConfig } from "./keychain-config";

export class KeychainParaAdapter extends BaseKeychainAdapter {
  readonly providerId = "para";

  private readonly config: KeychainParaConfig;
  private readonly signerByWalletId = new Map<string, Promise<ParaSigner>>();

  constructor(config: KeychainParaConfig) {
    super();
    this.config = config;
  }

  /**
   * Get the underlying Para signer for direct use with @solana/kit.
   */
  async getTransactionSigner(walletId?: string, _walletPublicKey?: Address): Promise<ParaSigner> {
    return this.getParaSigner(walletId);
  }

  private async getParaSigner(walletId?: string): Promise<ParaSigner> {
    if (!walletId) {
      throw new Error("Para wallet ID is required");
    }

    const cacheKey = walletId;
    const existing = this.signerByWalletId.get(cacheKey);
    if (existing) {
      return existing;
    }

    const created = ParaSigner.create({
      apiKey: this.config.apiKey,
      apiBaseUrl: custodyClusterConfig().para.origin,
      requestDelayMs: this.config.requestDelayMs,
      walletId: denormalizeParaWalletId(walletId),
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

function denormalizeParaWalletId(walletId: string): string {
  return walletId.startsWith("para_") ? walletId.slice("para_".length) : walletId;
}
