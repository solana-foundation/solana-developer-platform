import type { SignatureBytes } from "@solana/kit";
import type { z } from "zod";
import type { ProviderResponse } from "#/provider";

/**
 * A provider's verdict on a signing request. Every verdict keeps the provider's own status word
 * beside SDP's. A call that produced no verdict throws a {@link ProviderCallError} instead.
 */
export interface Signed {
  status: "signed";
  signature: SignatureBytes;
  providerStatus: string;
}

export interface Pending {
  status: "pending";
  providerStatus: string;
}

export interface Refused {
  status: "refused";
  reason: "policy" | "approver" | "cancelled";
  providerStatus: string;
}

export interface Failed {
  status: "failed";
  providerStatus: string;
}

/** Direct Signing: one request, answered with a signature or a refusal. */
export type SignResult = Signed | Refused | Failed;

/** A Custody Proposal the provider holds, under the provider's own id for it. */
export type Proposal = (Signed | Pending | Refused | Failed) & { providerId: string };

/** A proposal read: the proposal, or the provider's answer that it holds none under that reference. */
export type ProposalReading = Proposal | { status: "not_found" };

/** `accepted` means the provider took the cancellation request, not that the proposal is cancelled. */
export interface CancelResult {
  status: "accepted" | "declined";
}

/**
 * Why a provider call ended without a verdict, and whether the provider may have acted on the
 * request anyway. Only an answer that refuses the request itself rules that out.
 */
export const PROVIDER_CALL_FAILURES = {
  no_answer: { mayHaveExecuted: true },
  provider_fault: { mayHaveExecuted: true },
  unreadable_answer: { mayHaveExecuted: true },
  invalid_signature: { mayHaveExecuted: true },
  conflict: { mayHaveExecuted: true },
  credential: { mayHaveExecuted: false },
  rate_limited: { mayHaveExecuted: false },
  rejected: { mayHaveExecuted: false },
} as const satisfies Record<string, { mayHaveExecuted: boolean }>;

export type ProviderCallFailure = keyof typeof PROVIDER_CALL_FAILURES;

/** Carries the failure kind and the HTTP status only, never provider wording or a response body. */
export class ProviderCallError extends Error {
  readonly mayHaveExecuted: boolean;

  constructor(
    readonly kind: ProviderCallFailure,
    readonly httpStatus: number | null,
    options?: ErrorOptions
  ) {
    super(
      httpStatus === null
        ? `Custody provider call failed (${kind})`
        : `Custody provider call failed (${kind}, HTTP ${httpStatus})`,
      options
    );
    this.name = "ProviderCallError";
    this.mayHaveExecuted = PROVIDER_CALL_FAILURES[kind].mayHaveExecuted;
  }
}

function failureForStatus(status: number): ProviderCallFailure {
  if (status === 401 || status === 403) return "credential";
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500) return "provider_fault";
  // A conflict can mean an earlier request under the same id was accepted.
  if (status === 409) return "conflict";
  if (status >= 400) return "rejected";
  return "unreadable_answer";
}

/** The error for an answer a handler does not recognise as a verdict. */
export function unexpectedAnswer(response: ProviderResponse): ProviderCallError {
  return new ProviderCallError(failureForStatus(response.status), response.status);
}

/** Reads a successful answer's body, or throws the {@link ProviderCallError} for the answer. */
export function parseAnswer<Schema extends z.ZodType>(
  schema: Schema,
  response: ProviderResponse
): z.output<Schema> {
  if (response.status < 200 || response.status >= 300) throw unexpectedAnswer(response);
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new ProviderCallError("unreadable_answer", response.status, { cause: parsed.error });
  }
  return parsed.data;
}
