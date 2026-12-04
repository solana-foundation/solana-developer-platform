import type {
  CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND,
  CustodySigningFailureReason,
} from "@sdp/types/custody-proposals";
import type { Signature, SignatureBytes } from "@solana/kit";
import type { z } from "zod";
import type { ProviderResponse } from "#/provider";

/**
 * A provider's verdict on a sign-only request, in the phases of {@link CustodySignOnlyPhase}.
 * Every verdict keeps the provider's own status word beside SDP's. A call that produced no
 * verdict throws a {@link ProviderCallError} instead.
 */
interface Verdict<Phase extends CustodySignOnlyPhase> {
  phase: Phase;
  providerStatus: string;
}

export interface Signed extends Verdict<"signed"> {
  signature: SignatureBytes;
}

/** Still open at the provider, and a cancellation request may still stop it. */
export type Pending = Verdict<"pending">;

/** Still open at the provider, past the point where a cancellation request is known to stop it. */
export type Executing = Verdict<"executing">;

export type Cancelled = Verdict<"cancelled">;

export interface Failed extends Verdict<"failed"> {
  reason: CustodySigningFailureReason;
}

/** Direct Signing: one request, answered with a signature or a failure. */
export type SignResult = Signed | Failed;

/** A Custody Proposal the provider holds, under the provider's own id for it. */
export type Proposal = (Signed | Pending | Executing | Cancelled | Failed) & {
  providerId: string;
};

/**
 * What a provider said about a sign-only request, before the client checks it against the request
 * SDP made. A translator reports what came back and never decides whether to believe it.
 * `submitted`: the provider says it put the transaction on chain itself.
 */
export type ProposalAnswer = (
  | (Verdict<"signed"> & { signatures: readonly SignatureBytes[] })
  | Pending
  | Executing
  | Cancelled
  | Failed
  | { phase: "submitted"; providerStatus: string }
) & {
  providerId: string;
};

/** Where a transfer the provider builds and broadcasts itself stands. */
export type CustodyTransferPhase =
  (typeof CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND)["transfer"][number];

/** Where a sign-only Custody Proposal stands, as SDP records each observation of it. */
export type CustodySignOnlyPhase =
  (typeof CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND)["sign_only"][number];

interface TransferVerdict<Phase extends CustodyTransferPhase> {
  phase: Phase;
  providerId: string;
  providerStatus: string;
  /** The provider's bare sub-status code, when it gave one. Never its wording. */
  providerSubStatus: string | null;
}

/** What the provider reports it settled, for the caller to check against what it asked for. */
export interface TransferSettlement {
  signature: Signature;
  destinationAddress: string | null;
  amount: string | null;
  netAmount: string | null;
  requestedAmount: string | null;
  /** The network fee in lamports, or null when the provider charged it in another asset or gave none. */
  networkFeeLamports: bigint | null;
}

/**
 * A provider's verdict on a transfer it builds, signs and broadcasts. `pending` can still be
 * cancelled; `executing` is past that. `completed` means the provider reports the transfer
 * settled under a transaction signature.
 */
export type Transfer =
  | TransferVerdict<"pending">
  | TransferVerdict<"executing">
  | (TransferVerdict<"completed"> & { settlement: TransferSettlement })
  | (TransferVerdict<"failed"> & { reason: CustodySigningFailureReason })
  | TransferVerdict<"cancelled">;

/**
 * What a failed provider call settled. `refused`: the provider answered and declined, so nothing
 * was started. `unknown`: the provider may have acted on the request anyway, so the caller looks
 * the request up by its own id and never sends it again.
 */
export const PROVIDER_CALL_OUTCOMES = ["refused", "unknown"] as const;
export type ProviderCallOutcome = (typeof PROVIDER_CALL_OUTCOMES)[number];

/** Why a provider call ended without a verdict, and what that settled. */
export const PROVIDER_CALL_FAILURES = {
  no_answer: { outcome: "unknown" },
  provider_fault: { outcome: "unknown" },
  unreadable_answer: { outcome: "unknown" },
  invalid_signature: { outcome: "unknown" },
  conflict: { outcome: "unknown" },
  credential: { outcome: "refused" },
  rate_limited: { outcome: "refused" },
  rejected: { outcome: "refused" },
} as const satisfies Record<string, { outcome: ProviderCallOutcome }>;

export type ProviderCallFailure = keyof typeof PROVIDER_CALL_FAILURES;

/** The failures that prove the provider refused the request. */
export type ProviderRefusal = {
  [Kind in ProviderCallFailure]: (typeof PROVIDER_CALL_FAILURES)[Kind]["outcome"] extends "refused"
    ? Kind
    : never;
}[ProviderCallFailure];

/** Carries the failure kind and the HTTP status only, never provider wording or a response body. */
export class ProviderCallError extends Error {
  readonly outcome: ProviderCallOutcome;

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
    this.outcome = PROVIDER_CALL_FAILURES[kind].outcome;
  }

  /** The failure kind and HTTP status as one word, for logs that record an error's code. */
  get code(): string {
    return this.httpStatus === null ? this.kind : `${this.kind}_${this.httpStatus}`;
  }
}

/** Whether a call failed because the provider refused the request, so nothing was started. */
export function isProviderRefusal(
  error: ProviderCallError
): error is ProviderCallError & { kind: ProviderRefusal } {
  return error.outcome === "refused";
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
