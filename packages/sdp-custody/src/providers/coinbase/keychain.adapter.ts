import { createCdpSigner } from "@solana/keychain-cdp";
import type { Address, MessagePartialSigner, TransactionPartialSigner } from "@solana/kit";
import { BaseKeychainAdapter } from "#/providers/base-keychain.adapter";
import type { KeychainCoinbaseConfig } from "./keychain-config";

type CoinbaseSigner = TransactionPartialSigner & MessagePartialSigner;

export class KeychainCoinbaseAdapter extends BaseKeychainAdapter {
  readonly providerId = "coinbase_cdp";

  private readonly config: KeychainCoinbaseConfig;
  private readonly signerByWalletId = new Map<string, Promise<CoinbaseSigner>>();

  constructor(config: KeychainCoinbaseConfig) {
    super();
    this.config = config;
  }

  /**
   * Get the underlying Coinbase signer for direct use with @solana/kit.
   */
  async getTransactionSigner(
    walletId?: string,
    _walletPublicKey?: Address
  ): Promise<CoinbaseSigner> {
    return this.getCoinbaseSigner(walletId);
  }

  private async getCoinbaseSigner(walletId?: string): Promise<CoinbaseSigner> {
    if (!walletId) {
      throw new Error("Coinbase CDP wallet ID is required");
    }

    const cacheKey = walletId;
    const existing = this.signerByWalletId.get(cacheKey);
    if (existing) {
      return existing;
    }

    const created = createCdpSigner({
      cdpApiKeyId: this.config.apiKeyId,
      cdpApiKeySecret: this.config.apiKeySecret,
      cdpWalletSecret: this.config.walletSecret,
      address: denormalizeCoinbaseWalletId(walletId),
      requestDelayMs: this.config.requestDelayMs,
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

function denormalizeCoinbaseWalletId(walletId: string): string {
  return walletId.startsWith("cdp_") ? walletId.slice("cdp_".length) : walletId;
}
