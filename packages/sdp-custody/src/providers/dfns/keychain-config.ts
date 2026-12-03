import type { DfnsApiClient } from "./client";

export interface KeychainDfnsConfig {
  /** DFNS API client configured with org credentials */
  client: DfnsApiClient;

  /** Optional delay in ms between concurrent signing requests (default: 0) */
  requestDelayMs?: number;
}
