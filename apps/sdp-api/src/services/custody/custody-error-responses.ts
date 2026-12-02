import type { ProviderCallError, ProviderCallFailure } from "@sdp/custody/outcome";
import type { SigningError, SigningErrorCode } from "@sdp/custody/signing";
import { redactCredentialString } from "@sdp/redaction/credentials";
import { AppError, type ErrorCode } from "@/lib/errors";

/**
 * The `ErrorCode` a custody signing failure that reaches the API's error handler answers, never
 * the custody package's own code. It answers at that code's own status, so a signing error and an
 * `AppError` with the same code never disagree. The signer waist turns a policy refusal into
 * `CUSTODY_POLICY_REFUSED` naming the provider; that row here covers one that arrives any other way.
 */
const SIGNING_ERROR_CODES = {
  PROVIDER_NOT_CONFIGURED: "PROVIDER_NOT_CONFIGURED",
  WALLET_NOT_FOUND: "NOT_FOUND",
  NOT_FOUND: "NOT_FOUND",
  INVALID_REQUEST: "BAD_REQUEST",
  PROVIDER_CREDENTIAL_INVALID: "BAD_REQUEST",
  ALREADY_INITIALIZED: "CONFLICT",
  CONFLICT: "CONFLICT",
  POLICY_REFUSED: "CUSTODY_POLICY_REFUSED",
  NETWORK_ERROR: "CUSTODY_ERROR",
} as const satisfies Record<SigningErrorCode, ErrorCode>;

function safeSigningErrorMessage(err: SigningError): string {
  switch (err.code) {
    case "NETWORK_ERROR":
      return "The signing provider could not complete the request. Check provider status and try again.";
    case "PROVIDER_NOT_CONFIGURED":
      return "The signing provider is not configured. Check provider configuration and try again.";
    default:
      return redactCredentialString(err.message);
  }
}

export function signingErrorResponse(err: SigningError): AppError {
  return new AppError(SIGNING_ERROR_CODES[err.code], safeSigningErrorMessage(err));
}

/**
 * What the API answers when a custody provider call that failed without a verdict reaches the
 * error handler: one code and one fixed message per failure kind. A provider that is limiting or
 * rejecting SDP's own request is the provider's side of the exchange, never the caller's request.
 */
const PROVIDER_CALL_ERROR_RESPONSES = {
  no_answer: {
    code: "CUSTODY_ERROR",
    message: "The custody provider did not answer. Check provider status and try again.",
  },
  provider_fault: {
    code: "CUSTODY_ERROR",
    message:
      "The custody provider could not complete the request. Check provider status and try again.",
  },
  unreadable_answer: {
    code: "CUSTODY_ERROR",
    message: "The custody provider returned an answer SDP could not read.",
  },
  invalid_signature: {
    code: "CUSTODY_ERROR",
    message: "The custody provider returned a signature SDP could not accept.",
  },
  conflict: {
    code: "CONFLICT",
    message:
      "The custody provider reports a conflicting request. Check the request's status before trying again.",
  },
  credential: {
    code: "BAD_REQUEST",
    message:
      "The custody provider refused this credential. Check the provider API user and try again.",
  },
  rate_limited: {
    code: "PROVIDER_UNAVAILABLE",
    message: "The custody provider is limiting requests. Try again shortly.",
  },
  rejected: {
    code: "CUSTODY_ERROR",
    message: "The custody provider rejected the request.",
  },
} as const satisfies Record<ProviderCallFailure, { code: ErrorCode; message: string }>;

export function providerCallErrorResponse(err: ProviderCallError): AppError {
  const { code, message } = PROVIDER_CALL_ERROR_RESPONSES[err.kind];
  return new AppError(code, message, undefined, { cause: err });
}
