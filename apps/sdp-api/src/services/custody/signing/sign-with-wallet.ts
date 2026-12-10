import { randomUUID } from "node:crypto";
import type { CustodyClient } from "@sdp/custody/client";
import {
  type Failed,
  type Proposal,
  ProviderCallError,
  type SignResult,
} from "@sdp/custody/outcome";
import type { SignRequest } from "@sdp/custody/provider";
import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import type { MovementId } from "@sdp/types/movements";
import { getAbortablePromise, type SignatureBytes } from "@solana/kit";
import { custodyPolicyRefused, signingBlocked } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { custodyExecutionMode } from "@/services/custody/execution-mode";

/** How often a Custody Proposal is read while the request waits for its signature. */
const PROPOSAL_READ_INTERVAL_MS = 1_000;

/** How long withdrawing a proposal may spend at the provider: finding it, then cancelling it. */
const WITHDRAWAL_PROVIDER_TIMEOUT_MS = 10_000;

/**
 * The part of a signing call's time kept back for withdrawing a proposal that did not sign: the
 * provider calls above and the write that records their outcome. The wait for a signature ends
 * this much before the call's bound, so the withdrawal finishes inside it.
 */
const PROPOSAL_WITHDRAWAL_ALLOWANCE_MS = WITHDRAWAL_PROVIDER_TIMEOUT_MS + 2_000;

/**
 * Where SDP records a Custody Proposal it waits on inside a request. A wallet with none is
 * signed for without a record.
 */
export interface ProposalTracking {
  /**
   * Records the proposal and returns its id, which is sent as the external id. Runs before
   * anything is sent: when it throws, nothing reaches the provider.
   */
  create(): Promise<string>;
  /** Records a status. False when SDP has stopped this request: its signature is then withheld. */
  observe(externalId: string, proposal: Proposal): Promise<boolean>;
  /** Records that SDP stopped waiting, so a signature that still arrives is recorded as withheld. */
  stop(externalId: string): Promise<void>;
  /** Records that a signature already recorded as signed was never returned to the request. */
  withhold(externalId: string): Promise<void>;
  /** Records that the provider refused the create and holds no proposal under this id. */
  failUnaccepted(externalId: string): Promise<void>;
  /**
   * Records that SDP gave up on the proposal and claims its cancellation attempt, before anything
   * is sent. Null when no attempt can be claimed: reconciliation already owns it, or the proposal
   * can no longer be cancelled. Then nothing is sent.
   */
  claimWithdrawal(externalId: string, seen: SeenProposal | undefined): Promise<number | null>;
  /** Records what the provider answered to the claimed attempt's cancellation. */
  recordWithdrawal(
    externalId: string,
    attempt: number,
    cancellation: "cancel_accepted" | "cancel_ambiguous"
  ): Promise<void>;
}

export interface SignWithWalletOptions {
  provider: CustodyProvider;
  /** The movement this signature serves, which scopes the provider's execution mode. */
  movement: MovementId;
  /** Runs before a proposal is recorded and throws to refuse it; the client asks again before the create. */
  admit: () => Promise<void>;
  /** Ends the call early: the caller's abort, or another signature of the same batch failing. */
  signal: AbortSignal;
  /** The signing call's bound and when it started. A proposal's wait ends before the bound. */
  startedAt: number;
  timeoutMs: number;
  tracking: ProposalTracking | null;
}

export function signingTimedOut(timeoutMs: number): SigningError {
  return new SigningError(`Custody signing timed out after ${timeoutMs}ms`, "NETWORK_ERROR");
}

/**
 * The one way the API obtains a signature from a custody provider: the wallet's signature over
 * the transaction within the call's bound, or an error. Direct Signing is one request. A Custody
 * Proposal is recorded, created once, read until the provider decides, and withdrawn on every
 * exit that is not a verdict.
 */
export async function signWithWallet(
  client: CustodyClient,
  request: SignRequest,
  options: SignWithWalletOptions
): Promise<SignatureBytes> {
  // A movement the provider executes itself never signs here; everything else signs even for a
  // provider whose only other lane is async, and meets the provider's own refusal if it cannot.
  if (custodyExecutionMode(options.provider, options.movement) === "async")
    throw new SigningError("Custody provider requires async execution", "INVALID_REQUEST");
  if (client.sign) {
    return signatureOf(await client.sign(request, options.signal), options.provider);
  }
  if (client.proposal) {
    return signatureOf(await signedByProposal(client.proposal, request, options), options.provider);
  }
  throw new SigningError("Custody provider cannot sign", "PROVIDER_NOT_CONFIGURED");
}

type Proposals = NonNullable<CustodyClient["proposal"]>;
type Decided = Exclude<Proposal, { phase: "pending" | "executing" }>;

/** The provider's id and status for a proposal SDP gave up on, as last seen. */
export interface SeenProposal {
  providerId: string;
  providerStatus: string;
}

/** The verdict that ends a wait, or the notice that SDP stopped the request while it waited. */
type WaitResult = Decided | { phase: "withheld" };

async function signedByProposal(
  proposals: Proposals,
  request: SignRequest,
  { admit, signal, startedAt, timeoutMs, tracking }: SignWithWalletOptions
): Promise<SignResult> {
  // Refused or already ended: nothing is recorded and nothing is sent.
  signal.throwIfAborted();
  await admit();
  const externalId = tracking ? await tracking.create() : untrackedProposalId();
  const wait = new AbortController();
  const timer = setTimeout(
    () => wait.abort(signingTimedOut(timeoutMs)),
    Math.max(0, startedAt + timeoutMs - PROPOSAL_WITHDRAWAL_ALLOWANCE_MS - Date.now())
  );
  const waitSignal = AbortSignal.any([signal, wait.signal]);
  // What the provider last answered, so a failed wait knows what to withdraw.
  let seen: Proposal | undefined;
  let result: WaitResult;
  try {
    result = await waitForVerdict(
      proposals,
      request,
      { externalId, tracking, requestSignal: signal },
      waitSignal,
      (proposal) => {
        seen = proposal;
      }
    );
  } catch (error) {
    // Decided before the withdrawal runs: the wait's deadline passing during it changes nothing.
    const failure: unknown = waitSignal.aborted ? waitSignal.reason : error;
    clearTimeout(timer);
    await withdraw(proposals, request, externalId, tracking, {
      seen,
      // A conflicting answer leaves the last provider id unconfirmed as this request's.
      providerIdConfirmed: !(error instanceof ProviderCallError && error.kind === "conflict"),
      createRefused:
        seen === undefined && error instanceof ProviderCallError && error.outcome === "refused",
    });
    throw failure;
  } finally {
    clearTimeout(timer);
  }
  switch (result.phase) {
    case "signed":
    case "failed":
      return result;
    case "cancelled":
      return { phase: "failed", reason: "approver", providerStatus: result.providerStatus };
    case "withheld":
      throw new SigningError("The signing request was stopped", "INVALID_REQUEST");
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled proposal result: ${JSON.stringify(unhandled)}`);
    }
  }
}

async function waitForVerdict(
  proposals: Proposals,
  request: SignRequest,
  {
    externalId,
    tracking,
    requestSignal,
  }: { externalId: string; tracking: ProposalTracking | null; requestSignal: AbortSignal },
  signal: AbortSignal,
  onAnswer: (proposal: Proposal) => void
): Promise<WaitResult> {
  // The create is sent once. Whether it was accepted is settled by the withdrawal, never a resend.
  let proposal = await proposals.create({ ...request, externalId }, signal);
  let recordedStatus: string | undefined;
  let authorized = true;
  for (;;) {
    onAnswer(proposal);
    if (proposal.providerStatus !== recordedStatus) {
      // A request that already ended records its signature as withheld, never as handed out.
      if (tracking && proposal.phase === "signed" && requestSignal.aborted)
        await tracking.stop(externalId);
      // Recorded before a signature is returned: this is where a stopped request is noticed.
      if (tracking) authorized = await tracking.observe(externalId, proposal);
      // The request can end during that write. Checked again after it, with nothing awaited
      // between this check and the caller receiving the signature.
      if (tracking && authorized && proposal.phase === "signed" && requestSignal.aborted) {
        await tracking.withhold(externalId);
        authorized = false;
      }
      recordedStatus = proposal.providerStatus;
    }
    switch (proposal.phase) {
      case "signed":
        return authorized ? proposal : { phase: "withheld" };
      case "failed":
      case "cancelled":
        return proposal;
      case "pending":
      case "executing":
        break;
      default: {
        const unhandled: never = proposal;
        throw new Error(`Unhandled proposal phase: ${JSON.stringify(unhandled)}`);
      }
    }
    await getAbortablePromise(
      new Promise((resolve) => setTimeout(resolve, PROPOSAL_READ_INTERVAL_MS)),
      signal
    );
    const read = await proposals.read(
      { by: "provider_id", id: proposal.providerId },
      request,
      signal
    );
    if (read === null) throw new Error("The custody provider no longer holds the proposal");
    proposal = read;
  }
}

/** Where a proposal the request gave up on stands at the provider. */
type Standing =
  /** Open, and a cancellation request may still stop it. */
  | { at: "pending"; providerId: string; providerStatus: string }
  /** Open, past the point a cancellation request is known to stop it: reconciliation follows it. */
  | { at: "executing"; proposal: Extract<Proposal, { phase: "executing" }> }
  | { at: "decided"; proposal: Decided }
  /** The provider answered that it holds none. */
  | { at: "absent" }
  /** The provider could not be asked. */
  | { at: "unknown" };

async function standingOf(
  proposals: Proposals,
  request: SignRequest,
  externalId: string,
  wait: { seen: Proposal | undefined; providerIdConfirmed: boolean },
  signal: AbortSignal
): Promise<Standing> {
  const { seen } = wait;
  // The wait's last answer was about this request: it says where the proposal stands.
  if (seen !== undefined && wait.providerIdConfirmed) return standingFrom(seen);
  let found: Proposal | null;
  try {
    found = await proposals.read({ by: "external_id", id: externalId }, request, signal);
  } catch {
    return { at: "unknown" };
  }
  if (found === null) return { at: "absent" };
  // Reverified by external id: only the id the wait saw is cancelled, nothing in doubt.
  if (seen !== undefined && found.providerId !== seen.providerId) return { at: "unknown" };
  return standingFrom(found);
}

function standingFrom(proposal: Proposal): Standing {
  switch (proposal.phase) {
    case "pending":
      return {
        at: "pending",
        providerId: proposal.providerId,
        providerStatus: proposal.providerStatus,
      };
    case "executing":
      return { at: "executing", proposal };
    case "signed":
    case "failed":
    case "cancelled":
      return { at: "decided", proposal };
    default: {
      const unhandled: never = proposal;
      throw new Error(`Unhandled proposal phase: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Gives up on a proposal the request no longer waits for: finds it by external id when the create
 * went unanswered or the last answer was about another request, asks the provider to cancel it
 * while it can still be approved, and records what happened. A proposal the provider does not show is closed only when the provider refused its
 * create; otherwise it stays open for reconciliation. It never throws: the request fails with
 * the error that ended the wait.
 */
async function withdraw(
  proposals: Proposals,
  request: SignRequest,
  externalId: string,
  tracking: ProposalTracking | null,
  wait: { seen: Proposal | undefined; providerIdConfirmed: boolean; createRefused: boolean }
): Promise<void> {
  const signal = AbortSignal.timeout(WITHDRAWAL_PROVIDER_TIMEOUT_MS);
  const standing = await standingOf(proposals, request, externalId, wait, signal);
  let outcome: string;
  try {
    switch (standing.at) {
      case "pending": {
        if (tracking === null) {
          outcome = await cancelProposal(proposals, standing.providerId, signal);
          break;
        }
        // Claimed before the cancel is sent, so one cancellation goes out per attempt. The claim
        // also stops the request: a signature recorded while the cancel is in flight is withheld.
        const attempt = await tracking.claimWithdrawal(externalId, {
          providerId: standing.providerId,
          providerStatus: standing.providerStatus,
        });
        if (attempt === null) {
          outcome = "not_claimed";
          break;
        }
        const cancellation = await cancelProposal(proposals, standing.providerId, signal);
        outcome = cancellation;
        await tracking.recordWithdrawal(externalId, attempt, cancellation);
        break;
      }
      case "executing":
        // Never cancelled from here. Recorded as read, so reconciliation follows it from there and
        // a signature it later reports is withheld.
        outcome = "executing";
        await tracking?.stop(externalId);
        await tracking?.observe(externalId, standing.proposal);
        break;
      case "decided":
        outcome = "decided";
        // Stopped first, so a signature the provider already holds is recorded as withheld.
        await tracking?.stop(externalId);
        await tracking?.observe(externalId, standing.proposal);
        break;
      case "absent":
        if (wait.createRefused) {
          outcome = "never_accepted";
          await tracking?.failUnaccepted(externalId);
        } else {
          outcome = "not_found";
          await settleUnsentWithdrawal(tracking, externalId);
        }
        break;
      case "unknown":
        outcome = "unknown";
        await settleUnsentWithdrawal(tracking, externalId);
        break;
      default: {
        const unhandled: never = standing;
        throw new Error(`Unhandled proposal standing: ${JSON.stringify(unhandled)}`);
      }
    }
  } catch (error) {
    getLogger().warn(
      {
        event: "sdp_custody_signing_withdrawal_failed",
        proposal_id: externalId,
        standing: standing.at,
        ...describeError(error),
      },
      "Recording a withdrawn custody signing proposal did not complete"
    );
    return;
  }
  getLogger().warn(
    { event: "sdp_custody_signing_withdrawn", proposal_id: externalId, outcome },
    "Custody signing did not finish; inspect the proposal's cancellation status"
  );
}

async function cancelProposal(
  proposals: Proposals,
  providerId: string,
  signal: AbortSignal
): Promise<"cancel_accepted" | "cancel_ambiguous"> {
  const accepted = await proposals.cancel(providerId, signal).catch(() => false);
  return accepted ? "cancel_accepted" : "cancel_ambiguous";
}

/** Nothing was sent: the attempt is recorded as ambiguous, and reconciliation cancels later. */
async function settleUnsentWithdrawal(
  tracking: ProposalTracking | null,
  externalId: string
): Promise<void> {
  if (tracking === null) return;
  const attempt = await tracking.claimWithdrawal(externalId, undefined);
  if (attempt !== null) await tracking.recordWithdrawal(externalId, attempt, "cancel_ambiguous");
}

function untrackedProposalId(): string {
  return `sdpsign_${randomUUID()}`;
}

function signatureOf(result: SignResult, provider: CustodyProvider): SignatureBytes {
  switch (result.phase) {
    case "signed":
      return result.signature;
    case "failed":
      throw refusalFor(result, provider);
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled signing verdict: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The cause carries the provider's raw status only, never its wording. */
function refusalFor(failed: Failed, provider: CustodyProvider): Error {
  const cause = new Error(
    `The custody provider refused to sign (${failed.reason}, ${failed.providerStatus})`
  );
  switch (failed.reason) {
    case "policy":
      return custodyPolicyRefused(cause, provider);
    case "blocked":
      return signingBlocked(cause);
    // API callers do not yet see who ended a request; both answer as an unexpected error.
    case "approver":
    case "provider":
      return cause;
    default: {
      const unhandled: never = failed.reason;
      throw new Error(`Unhandled signing failure reason: ${String(unhandled)}`);
    }
  }
}
