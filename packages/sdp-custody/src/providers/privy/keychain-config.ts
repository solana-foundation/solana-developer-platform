export interface KeychainPrivyConfig {
  /** Privy application ID */
  appId: string;

  /** Privy application secret */
  appSecret: string;

  /** Optional delay in ms between concurrent signing requests (default: 0) */
  requestDelayMs?: number;

  /** The wallet a BYOK connection signs with, stored as `privy_<id>`. */
  defaultWalletId?: string;
}
