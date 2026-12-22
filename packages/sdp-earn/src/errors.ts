import type { EarnProviderSettlementMismatchReason } from "@sdp/types/earn-provider-orders";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { z } from "zod";
import type { EarnVaultPositionSnapshot } from "#/types";

/** A provider verified the owner's deposit source while building the plan. */
export const vaultDepositShortfall = z.object({
  mint: z.string(),
  kind: z.enum(["missing_token_account", "insufficient_balance"]),
});
export type VaultDepositShortfall = z.infer<typeof vaultDepositShortfall>;

export type SdpEarnErrorCode =
  | "BAD_REQUEST"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "NOT_IMPLEMENTED"
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_UNAVAILABLE";

const ERROR_STATUS_CODES: Record<SdpEarnErrorCode, number> = {
  BAD_REQUEST: 400,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  PROVIDER_NOT_CONFIGURED: 503,
  PROVIDER_UNAVAILABLE: 503,
};

const DEFAULT_ERROR_MESSAGES: Record<SdpEarnErrorCode, string> = {
  BAD_REQUEST: "Invalid request",
  CONFLICT: "Resource already exists",
  RATE_LIMITED: "Too many requests",
  INTERNAL_ERROR: "An internal error occurred",
  NOT_IMPLEMENTED: "This Earn operation is not implemented yet",
  PROVIDER_NOT_CONFIGURED: "Earn provider is not configured for this environment",
  PROVIDER_UNAVAILABLE: "Earn provider is temporarily unavailable",
};

export class SdpEarnError extends Error {
  public readonly statusCode: number;

  constructor(
    public readonly code: SdpEarnErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
    options?: ErrorOptions
  ) {
    super(message || DEFAULT_ERROR_MESSAGES[code], options);
    this.name = "SdpEarnError";
    this.statusCode = ERROR_STATUS_CODES[code];
  }
}

/** An unavailable vault within an otherwise readable position batch. */
export interface EarnVaultPositionReadFailure {
  readonly providerReference: string;
  readonly cause: unknown;
}

/** Preserves useful reads without making an incomplete batch look complete. */
export class PartialEarnVaultPositionReadError extends SdpEarnError {
  constructor(
    readonly snapshots: readonly EarnVaultPositionSnapshot[],
    readonly failures: readonly EarnVaultPositionReadFailure[]
  ) {
    super("PROVIDER_UNAVAILABLE", "Could not read all requested vault positions", undefined, {
      cause: new AggregateError(
        failures.map(
          ({ providerReference, cause }) =>
            new Error(`Vault ${providerReference} read failed`, { cause })
        ),
        "Vault position reads failed"
      ),
    });
    this.name = "PartialEarnVaultPositionReadError";
  }
}

/** Non-retryable provider evidence conflict, distinct from a transient upstream outage. */
export class ProviderSettlementMismatchError extends SdpEarnError {
  constructor(
    readonly reason: EarnProviderSettlementMismatchReason,
    message: string,
    readonly amounts?: { readonly expectedAmount: string; readonly observedAmount: string }
  ) {
    super("CONFLICT", message, { reason, ...amounts });
    this.name = "ProviderSettlementMismatchError";
  }
}

export function badRequest(message?: string, details?: Record<string, unknown>): SdpEarnError {
  return new SdpEarnError("BAD_REQUEST", message, details);
}

export function internalError(message?: string): SdpEarnError {
  return new SdpEarnError("INTERNAL_ERROR", message);
}

export function providerNotConfigured(message?: string, options?: ErrorOptions): SdpEarnError {
  return new SdpEarnError("PROVIDER_NOT_CONFIGURED", message, undefined, options);
}

export function providerUnavailable(
  message?: string,
  details?: Record<string, unknown>
): SdpEarnError {
  return new SdpEarnError("PROVIDER_UNAVAILABLE", message, details);
}

// `EarnProviderId | string`: provider ids read from DB rows are OPEN strings
// (ADR 0001 drift rule — a row can outlive its provider's registry entry), and
// the capability answer for one of those is exactly this error. The union
// keeps registry-typed call sites checked while admitting row-sourced ids.
export function notImplemented(
  provider: EarnProviderId | (string & {}),
  operation: string
): SdpEarnError {
  return new SdpEarnError("NOT_IMPLEMENTED", `${provider} ${operation} is not implemented yet`, {
    provider,
    operation,
  });
}
