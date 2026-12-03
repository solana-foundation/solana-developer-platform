export interface KeychainTurnkeyConfig {
  /** Turnkey API public key (compressed P-256 public key, hex) */
  apiPublicKey: string;

  /** Turnkey API private key (P-256 private key, hex) */
  apiPrivateKey: string;

  /** Turnkey organization ID */
  organizationId: string;

  /** Optional delay in ms between concurrent signing requests (default: 0) */
  requestDelayMs?: number;
}
