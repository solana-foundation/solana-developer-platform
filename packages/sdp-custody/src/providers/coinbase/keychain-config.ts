export interface KeychainCoinbaseConfig {
  /** Coinbase CDP API key identifier */
  apiKeyId: string;

  /** Coinbase CDP API key secret (PEM or base64 key material, per CDP auth mode) */
  apiKeySecret: string;

  /** Coinbase CDP wallet secret (base64 PKCS#8 DER) for X-Wallet-Auth */
  walletSecret: string;

  /** Optional delay in ms between concurrent signing requests (default: 0) */
  requestDelayMs?: number;
}
