import type { VaultProviderErrorCodeOf } from "@sdp/earn/types";

/**
 * Error taxonomy for `@sdp/wisdomtree` — the package's own class, per the
 * provider-package convention (`SdpKaminoError` precedent): the API layer maps
 * codes it recognizes onto HTTP answers and rethrows the rest. See
 * `rethrowVaultProviderFailure` for the shared mapping. Invalid amounts,
 * refused deposits or withdrawals and missing compliance approval return
 * 400. Unreadable state returns a retryable 503.
 */
export type SdpWisdomTreeErrorCode = VaultProviderErrorCodeOf<
  /** The fund's instrument does not exist on the requested cluster. */
  | "CLUSTER_UNSUPPORTED"
  /** Caller-fault amount problems: unparsable, zero, or sub-atomic precision. */
  | "INVALID_AMOUNT"
  /**
   * The subscription refuses: the fund is paused (settlement disabled), so the
   * USDC leg could land without WisdomTree ever delivering shares.
   */
  | "DEPOSIT_REFUSED"
  /** The issuer must allow the destination to receive shares before payment. */
  | "COMPLIANCE_APPROVAL_REQUIRED"
  /**
   * The redemption refuses: the fund is paused, or the compliance hook does
   * not recognize a wallet — hook resolution failing IS the KYC gate answering
   * no. The hook only ever gates builds of fund-token transfers, which SDP
   * builds for redemptions alone.
   */
  | "WITHDRAW_REFUSED"
  /** A chain read failed or returned an account this package refuses to trust. */
  | "VAULT_UNREADABLE"
  /**
   * The live mint does not match the measured registry (wrong owner program,
   * decimals, or transfer-hook program). Refusing is the point: building
   * against a drifted instrument moves money under stale assumptions.
   */
  | "MINT_MISMATCH"
>;

export class SdpWisdomTreeError extends Error {
  constructor(
    public readonly code: SdpWisdomTreeErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SdpWisdomTreeError";
  }
}
