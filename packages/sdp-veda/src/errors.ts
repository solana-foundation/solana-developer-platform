import type { VaultProviderErrorCodeOf } from "@sdp/earn/types";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";

/**
 * Errors this package raises, mirroring `@sdp/earn/errors` in shape: a `code`
 * the API can map to a status, and a message that says what was actually wrong.
 *
 * Deliberately NOT re-using `@sdp/earn`'s constructors — the same call the
 * Kamino package makes. `@sdp/earn` owns the CATALOGUE taxonomy (HTTP statuses,
 * provider-configured checks); this package owns a build taxonomy, and sharing
 * constructors would make an instruction-builder failure look like a provider
 * outage to anything matching on `SdpEarnError`.
 */
export type SdpVedaErrorCode = VaultProviderErrorCodeOf<
  /** A caller amount that is malformed, zero, over-precise, or out of range. */
  | "INVALID_AMOUNT"
  | "DEPOSIT_LIMIT_EXCEEDED"
  | "WITHDRAWAL_LIMIT_EXCEEDED"
  /** Vault, asset or position state could not be read on this cluster. */
  | "VAULT_UNREADABLE"
  /** An emitted instruction named a program that is not this cluster's. */
  | "PROGRAM_MISMATCH"
  /** SDP has no confirmed Veda deployment for the cluster in play. */
  | "DEPLOYMENT_NOT_CONFIGURED"
  /** The live deployment does not satisfy what SDP requires of it. */
  | "INCOMPATIBLE_DEPLOYMENT"
  /** The vault refuses this deposit right now (paused, capped, asset off). */
  | "DEPOSIT_REFUSED"
  /** The vault refuses this exit right now (paused, locked, restricted). */
  | "WITHDRAW_REFUSED"
  /** Queue discount/deadline values are invalid, or cancellation is too early. */
  | "INVALID_QUEUE_PARAMETERS"
  /** The named queue request is already closed or does not exist. */
  | "WITHDRAWAL_REQUEST_NOT_FOUND"
  /** The vault requires an external compliance approval SDP does not implement. */
  | "COMPLIANCE_APPROVAL_REQUIRED"
  /** The vault's configuration cannot be expressed by SDP's deposit contract. */
  | "UNSUPPORTED_VAULT"
>;

export class SdpVedaError extends Error {
  constructor(
    readonly code: SdpVedaErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SdpVedaError";
  }
}

/**
 * SDP has no confirmed Veda deployment for this cluster.
 *
 * A missing entry in `VEDA_DEPLOYMENTS` is a configuration error. Building against an
 * unverified address is the failure this refuses to risk.
 */
export function deploymentNotConfigured(cluster: SolanaCluster): SdpVedaError {
  return new SdpVedaError(
    "DEPLOYMENT_NOT_CONFIGURED",
    `SDP has no confirmed Veda deployment for ${cluster}. Add its program and vault-state ` +
      "addresses to @sdp/types/veda-programs once Veda confirms them."
  );
}

/**
 * Preserve the underlying RPC or decoding cause. Cluster identity is proved
 * separately; an unreadable vault alone does not establish a cluster mismatch.
 */
export function vaultUnreadable(
  vault: string,
  cluster: SolanaCluster,
  cause: unknown
): SdpVedaError {
  return new SdpVedaError(
    "VAULT_UNREADABLE",
    `Veda vault ${vault} could not be read on ${cluster}. The RPC request or vault state is unavailable.`,
    { cause }
  );
}
