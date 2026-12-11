import { CUSTODY_PROVIDER_CATALOG_BY_ID, type CustodyProvider } from "@sdp/types/custody";
import {
  type CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND,
  CUSTODY_SIGNING_FAILURE_REASONS,
  type CustodySigningFailureReason,
} from "@sdp/types/custody-proposals";
import type { SafeProxyErrorCode } from "@sdp/types/safe-proxy";
import type { Signature, SignatureBytes } from "@solana/kit";
import { z } from "zod";
import type { CustodyOperation } from "#/client";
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

/** A local approval deadline prevented the client from dispatching any mutation. */
export class CustodyApprovalExpiredError extends Error {
  constructor() {
    super("The custody approval deadline passed before submission");
  }
}

/**
 * A provider create failed before its request could reach the provider, so nothing was sent and
 * the executor may end the attempt: no permanent external identity exists to observe. Never
 * thrown once the request itself may have left.
 */
export class AsyncCreateNotSentError extends Error {
  constructor(cause: unknown) {
    super("The custody create failed before its request was sent", { cause });
    this.name = "AsyncCreateNotSentError";
  }
}

/** A program call the provider signs and broadcasts, never returning signed bytes to SDP. */
const asyncTransactionVerdict = z.object({
  providerId: z.string(),
  providerStatus: z.string(),
  /** The provider's bare sub-status code, when it gave one. Never its wording. */
  providerSubStatus: z.string().nullable(),
});

export const asyncTransactionSchema = z.discriminatedUnion("phase", [
  asyncTransactionVerdict.extend({ phase: z.literal("pending") }),
  asyncTransactionVerdict.extend({ phase: z.literal("executing") }),
  asyncTransactionVerdict.extend({
    phase: z.literal("completed"),
    signature: z.custom<Signature>(),
  }),
  asyncTransactionVerdict.extend({
    phase: z.literal("failed"),
    reason: z.enum(CUSTODY_SIGNING_FAILURE_REASONS),
    signature: z.custom<Signature>().nullable().optional(),
  }),
  asyncTransactionVerdict.extend({ phase: z.literal("cancelled") }),
]);

export type AsyncTransaction = z.infer<typeof asyncTransactionSchema>;

/**
 * What a failed provider call settled. `refused`: nothing reached the provider, or the provider
 * declined; nothing was started. `unknown`: the provider may have acted on the request anyway, so the caller looks
 * the request up by its own id and never sends it again.
 */
export const PROVIDER_CALL_OUTCOMES = ["refused", "unknown"] as const;
export type ProviderCallOutcome = (typeof PROVIDER_CALL_OUTCOMES)[number];

/**
 * Why a provider call ended without a verdict, and what that settled. `refused_by_proxy`: Safe
 * Proxy, which SDP sends provider requests through, refused the request before it reached the
 * provider.
 */
export const PROVIDER_CALL_FAILURES = {
  no_answer: { outcome: "unknown" },
  refused_by_proxy: { outcome: "refused" },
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

/**
 * What a conflict was about. `other_request`: the answer is about a different request, wallet or
 * asset. `broadcast`: the provider broadcast a request it was asked only to sign.
 * `signature_count`: the provider reported a signature without exactly one signed message.
 * `provider_reported`: the provider itself answered HTTP 409.
 */
export const PROVIDER_CALL_CONFLICT_REASONS = [
  "other_request",
  "broadcast",
  "signature_count",
  "provider_reported",
] as const;
export type ProviderCallConflictReason = (typeof PROVIDER_CALL_CONFLICT_REASONS)[number];

/**
 * Why a call ended without a verdict. Only a conflict says what conflicted. A Safe Proxy refusal
 * names Safe Proxy's error code when its answer carried a readable one.
 */
export type ProviderCallFault =
  | { kind: "conflict"; reason: ProviderCallConflictReason }
  | { kind: "refused_by_proxy"; proxyCode?: SafeProxyErrorCode }
  | { kind: Exclude<ProviderCallFailure, "conflict" | "refused_by_proxy"> };

function describeFault(fault: ProviderCallFault, httpStatus: number | null): string {
  const what = fault.kind === "conflict" ? `conflict: ${fault.reason}` : fault.kind;
  return httpStatus === null ? what : `${what}, HTTP ${httpStatus}`;
}

/**
 * What a handler or sender throws for a call that ended without a verdict. It names no provider
 * or operation: the client turns it into the {@link ProviderCallError} its caller sees.
 */
export class UnattributedCallError extends Error {
  constructor(
    readonly fault: ProviderCallFault,
    readonly httpStatus: number | null,
    options?: ErrorOptions
  ) {
    super(`Custody provider call failed (${describeFault(fault, httpStatus)})`, options);
    this.name = "UnattributedCallError";
  }

  get kind(): ProviderCallFailure {
    return this.fault.kind;
  }
}

/**
 * A provider call that ended without a verdict, under the provider and operation it was. Carries
 * those names, the failure and the HTTP status only, never provider wording or a response body.
 */
export class ProviderCallError extends Error {
  readonly outcome: ProviderCallOutcome;

  constructor(
    readonly provider: CustodyProvider,
    readonly operation: CustodyOperation,
    readonly fault: ProviderCallFault,
    readonly httpStatus: number | null,
    options?: ErrorOptions
  ) {
    super(
      `${CUSTODY_PROVIDER_CATALOG_BY_ID[provider].label} ${operation} failed (${describeFault(fault, httpStatus)})`,
      options
    );
    this.name = "ProviderCallError";
    this.outcome = PROVIDER_CALL_FAILURES[fault.kind].outcome;
  }

  get kind(): ProviderCallFailure {
    return this.fault.kind;
  }

  /** The failure kind, a conflict's reason and the HTTP status as one word, for logs that record an error's code. */
  get code(): string {
    const what = this.fault.kind === "conflict" ? `conflict_${this.fault.reason}` : this.fault.kind;
    return this.httpStatus === null ? what : `${what}_${this.httpStatus}`;
  }
}

/** The client's error for a failure a handler or sender threw. It keeps that failure's own cause. */
export function attributeCallError(
  provider: CustodyProvider,
  operation: CustodyOperation,
  failure: UnattributedCallError
): ProviderCallError {
  return new ProviderCallError(provider, operation, failure.fault, failure.httpStatus, {
    cause: failure.cause,
  });
}

/** Whether a call failed because the provider refused the request, so nothing was started. */
export function isProviderRefusal(
  error: ProviderCallError
): error is ProviderCallError & { kind: ProviderRefusal } {
  return error.outcome === "refused";
}

/** Safe Proxy refused the request because it cannot use the credential the request names. */
export function isUnusableCredentialRefusal(error: UnattributedCallError): boolean {
  if (error.fault.kind !== "refused_by_proxy") return false;
  const { proxyCode } = error.fault;
  return (
    proxyCode === "sdp_safe_proxy_credential_unusable" ||
    proxyCode === "sdp_safe_proxy_credential_not_found"
  );
}

function faultForStatus(status: number): ProviderCallFault {
  if (status === 401 || status === 403) return { kind: "credential" };
  if (status === 429) return { kind: "rate_limited" };
  if (status === 408 || status >= 500) return { kind: "provider_fault" };
  // A conflict can mean an earlier request under the same id was accepted.
  if (status === 409) return { kind: "conflict", reason: "provider_reported" };
  if (status >= 400) return { kind: "rejected" };
  return { kind: "unreadable_answer" };
}

/** The error for an answer a handler does not recognise as a verdict. */
export function unexpectedAnswer(response: ProviderResponse): UnattributedCallError {
  return new UnattributedCallError(faultForStatus(response.status), response.status);
}

/** Reads a successful answer's body, or throws the {@link UnattributedCallError} for the answer. */
export function parseAnswer<Schema extends z.ZodType>(
  schema: Schema,
  response: ProviderResponse
): z.output<Schema> {
  if (response.status < 200 || response.status >= 300) throw unexpectedAnswer(response);
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new UnattributedCallError({ kind: "unreadable_answer" }, response.status, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}
