import type { VaultProviderErrorCodeOf } from "@sdp/earn/types";
export type PlumeErrorCode = VaultProviderErrorCodeOf<
  | "INVALID_AMOUNT"
  | "DEPLOYMENT_NOT_CONFIGURED"
  | "DEPOSIT_REFUSED"
  | "WITHDRAW_REFUSED"
  | "WITHDRAWAL_LIMIT_EXCEEDED"
  | "COMPLIANCE_APPROVAL_REQUIRED"
  | "VAULT_UNREADABLE"
>;
export class SdpPlumeError extends Error {
  constructor(
    readonly code: PlumeErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "SdpPlumeError";
  }
}
