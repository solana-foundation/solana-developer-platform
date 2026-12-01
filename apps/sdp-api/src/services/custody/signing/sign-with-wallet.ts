import { randomUUID } from "node:crypto";
import type { CustodyClient } from "@sdp/custody/client";
import type { Failed, Proposal, SignResult } from "@sdp/custody/outcome";
import type { SignRequest } from "@sdp/custody/provider";
import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import { getAbortablePromise, type SignatureBytes } from "@solana/kit";
import { custodyPolicyRefused } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";

/** How often a Custody Proposal is read while the request waits for its signature. */
const PROPOSAL_READ_INTERVAL_MS = 1_000;

/** How long withdrawing a proposal may spend at the provider: finding it, then cancelling it. */
const WITHDRAWAL_PROVIDER_TIMEOUT_MS = 10_000;

/**
 * The part of a signing call's time kept back for withdrawing a proposal that did not sign: the
 * provider calls above and the write that records their outcome. The wait for a signature ends
 * this much before the call's bound, so the withdrawal finishes inside it.
 */
export const PROPOSAL_WITHDRAWAL_ALLOWANCE_MS = WITHDRAWAL_PROVIDER_TIMEOUT_MS + 2_000;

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
  /** Records that the provider holds no proposal under this id. */
  failUnaccepted(externalId: string): Promise<void>;
  /** Records that SDP gave up on the proposal and what the provider answered to its cancellation. */
  settleWithdrawal(
    externalId: string,
    providerId: string | undefined,
    cancellation: "cancel_accepted" | "cancel_ambiguous"
  ): Promise<void>;
}

export interface SignWithWalletOptions {
  provider: CustodyProvider;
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
  if (client.sign) {
    return signatureOf(await client.sign(request, options.signal), options.provider);
  }
  if (client.proposal) {
    return signatureOf(await signedByProposal(client.proposal, request, options), options.provider);
  }
  throw new SigningError("Custody provider cannot sign", "PROVIDER_NOT_CONFIGURED");
}

type Proposals = NonNullable<CustodyClient["proposal"]>;
type Decided = Exclude<Proposal, { phase: "pending" }>;

/** The verdict that ends a wait, or the notice that SDP stopped the request while it waited. */
type WaitResult = Decided | { phase: "withheld" };

async function signedByProposal(
  proposals: Proposals,
  request: SignRequest,
  { signal, startedAt, timeoutMs, tracking }: SignWithWalletOptions
): Promise<SignResult> {
  const externalId = tracking ? await tracking.create() : untrackedProposalId();
  const wait = new AbortController();
  const timer = setTimeout(
    () => wait.abort(signingTimedOut(timeoutMs)),
    Math.max(0, startedAt + timeoutMs - PROPOSAL_WITHDRAWAL_ALLOWANCE_MS - Date.now())
  );
  const waitSignal = AbortSignal.any([signal, wait.signal]);
  // What the provider last named the proposal, so a failed wait knows what to withdraw.
  const known: { providerId: string | undefined } = { providerId: undefined };
  let result: WaitResult;
  try {
    result = await waitForVerdict(proposals, request, externalId, tracking, waitSignal, known);
  } catch (error) {
    await withdraw(proposals, request, externalId, known.providerId, tracking);
    throw waitSignal.aborted ? waitSignal.reason : error;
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
  externalId: string,
  tracking: ProposalTracking | null,
  signal: AbortSignal,
  known: { providerId: string | undefined }
): Promise<WaitResult> {
  // The create is sent once. Whether it was accepted is settled by the withdrawal, never a resend.
  let proposal = await proposals.create({ ...request, externalId }, signal);
  let recordedStatus: string | undefined;
  let authorized = true;
  for (;;) {
    known.providerId = proposal.providerId;
    if (proposal.providerStatus !== recordedStatus) {
      // Recorded before a signature is returned: this is where a stopped request is noticed.
      if (tracking) authorized = await tracking.observe(externalId, proposal);
      recordedStatus = proposal.providerStatus;
    }
    switch (proposal.phase) {
      case "signed":
        return authorized ? proposal : { phase: "withheld" };
      case "failed":
      case "cancelled":
        return proposal;
      case "pending":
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

/**
 * Gives up on a proposal the request no longer waits for: finds it when the create went
 * unanswered, asks the provider to cancel it while it can still be approved, and records what
 * happened. It never throws; the request fails with the error that ended the wait.
 */
async function withdraw(
  proposals: Proposals,
  request: SignRequest,
  externalId: string,
  knownProviderId: string | undefined,
  tracking: ProposalTracking | null
): Promise<void> {
  const signal = AbortSignal.timeout(WITHDRAWAL_PROVIDER_TIMEOUT_MS);
  let providerId = knownProviderId;
  let outcome: "absent" | "decided" | "cancel_accepted" | "cancel_ambiguous" = "cancel_ambiguous";
  try {
    let cancellable = true;
    if (providerId === undefined) {
      const found = await proposals.read({ by: "external_id", id: externalId }, request, signal);
      if (found === null) {
        outcome = "absent";
        await tracking?.failUnaccepted(externalId);
      } else {
        providerId = found.providerId;
        if (found.phase !== "pending") {
          cancellable = false;
          outcome = "decided";
          await tracking?.observe(externalId, found);
        }
      }
    }
    if (providerId !== undefined && cancellable) {
      let accepted = false;
      try {
        accepted = await proposals.cancel(providerId, signal);
      } finally {
        outcome = accepted ? "cancel_accepted" : "cancel_ambiguous";
        await tracking?.settleWithdrawal(externalId, providerId, outcome);
      }
    }
  } catch (error) {
    getLogger().warn(
      {
        event: "sdp_custody_signing_withdrawal_failed",
        proposal_id: externalId,
        ...describeError(error),
      },
      "Withdrawing a custody signing proposal did not complete"
    );
  }
  getLogger().warn(
    {
      event: "sdp_custody_signing_withdrawn",
      proposal_id: externalId,
      provider_proposal_id: providerId,
      outcome,
    },
    "Custody signing did not finish; inspect the proposal's cancellation status"
  );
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
