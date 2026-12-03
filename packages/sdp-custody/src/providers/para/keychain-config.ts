export interface KeychainParaConfig {
  /** Para API key (X-API-Key) */
  apiKey: string;

  /** Optional delay in ms between concurrent signing requests (default: 0) */
  requestDelayMs?: number;
}
