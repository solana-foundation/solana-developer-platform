import type { VaultProviderErrorCodeOf } from "@sdp/earn/types";
export type SdpJupiterLendErrorCode = VaultProviderErrorCodeOf<
  | "INVALID_AMOUNT"
  | "DEPOSIT_LIMIT_EXCEEDED"
  | "VAULT_UNREADABLE"
  | "CLUSTER_UNSUPPORTED"
  | "PROGRAM_MISMATCH"
>;

export class SdpJupiterLendError extends Error {
  constructor(
    readonly code: SdpJupiterLendErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SdpJupiterLendError";
  }
}
