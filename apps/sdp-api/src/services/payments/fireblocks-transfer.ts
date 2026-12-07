import { CUSTODY_CLUSTER_CONFIG } from "@sdp/custody/cluster-config";
import {
  isProviderRefusal,
  ProviderCallError,
  type ProviderRefusal,
  type Transfer,
  type TransferSettlement,
} from "@sdp/custody/outcome";
import { compareDecimalAmounts, parseDecimalAmount } from "@sdp/solana/amount";
import {
  type CustodyProposalEvent,
  createCustodyProposalState,
  isCancellableCustodyProposalPhase,
  isTerminalCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import {
  isFireblocksTransactionCancelled,
  isFireblocksTransactionFailed,
} from "@sdp/types/fireblocks";
import { isSuccessfulPaymentTransferStatus } from "@sdp/types/payments";
import { assertIsSignature } from "@solana/kit";
import type { CustodyProposalRow } from "@/db/repositories/custody-proposals.repository";
import type { PaymentsRepository, PaymentTransferRow } from "@/db/repositories/payments.repository";
import { AppError, badRequest, conflict, custodyPolicyRefusalMessage } from "@/lib/errors";
import { legacyFireblocksProposalState } from "@/lib/fireblocks-proposal-compatibility";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import {
  type CustodyTransferProposer,
  transferProposalIntentSchema as intentSchema,
  ProposalNotSentError,
} from "@/services/custody/signing/admitted-transfer-proposer";
import {
  createOrgTransferProposalCanceller,
  createOrgTransferProposalReader,
} from "@/services/solana/signer";
import type { Env } from "@/types/env";
import {
  applyProposalEvent,
  applyProposalEventInTransaction,
  type ProposalEventResult,
  type ProposalLedger,
} from "./custody-proposal-ledger";
import {
  custodyTransferBindingSchema,
  fireblocksProposalBindingSchema,
} from "./fireblocks-proposal-compatibility";

/** Adopt legacy facts once; subsequent state belongs to the proposal repository. */
export async function ensureTransferProposal(
  ledger: Pick<ProposalLedger, "repo" | "proposals">,
  row: PaymentTransferRow,
  now: number = Date.now()
): Promise<CustodyProposalRow> {
  const current = await currentRow(ledger.repo, row);
  if (current.provider_data.custodyTransfer !== undefined) {
    const binding = custodyTransferBindingSchema.parse(current.provider_data.custodyTransfer);
    if (binding.provider !== "anchorage") throw conflict("Invalid custody transfer provider");
    return ledger.proposals.ensureForTransfer({
      transfer: current,
      provider: "anchorage",
      binding,
      state: createCustodyProposalState(),
      now: new Date(now).toISOString(),
    });
  }
  const binding = fireblocksProposalBindingSchema.parse({
    ...intentSchema.parse(current.provider_data.fireblocksTransfer),
    version: 1,
    provider: "fireblocks",
  });
  const proposal = await ledger.proposals.ensureForTransfer({
    transfer: current,
    provider: "fireblocks",
    binding,
    state: legacyFireblocksProposalState(current),
    now: new Date(now).toISOString(),
  });
  custodyTransferBindingSchema.parse(proposal.binding);
  return proposal;
}

export function isFireblocksTransfer(row: PaymentTransferRow): boolean {
  return (
    row.provider_data.fireblocksTransfer !== undefined ||
    row.provider_data.custodyTransfer !== undefined
  );
}

function providerFailure(transfer: Transfer, provider: string): string {
  if (provider === "anchorage")
    return `Anchorage ${transfer.providerStatus}. Review this withdrawal in Anchorage.`;
  const subStatus = transfer.providerSubStatus === null ? "" : ` (${transfer.providerSubStatus})`;
  const next =
    transfer.providerStatus === "BLOCKED"
      ? " Check this transfer's approval and destination rules in Fireblocks."
      : " Review this transaction in Fireblocks.";
  return `Fireblocks ${transfer.providerStatus}${subStatus}.${next}`;
}

/** Whether a fee was charged in SOL, under either cluster's name for it. */
function isSolFeeAsset(asset: string): boolean {
  return Object.values(CUSTODY_CLUSTER_CONFIG).some(
    (cluster) => cluster.fireblocks.nativeAsset === asset
  );
}

interface FailureRecord {
  error: string;
  providerData: { executionFailure?: { code: "CUSTODY_POLICY_REFUSED" } };
}

/**
 * What a failed native transfer records. A confirmed policy block keeps the custody policy
 * refusal's message and code, so the row, the dashboard and a replay of its key read like a
 * refused signature (HOO-2478); any other failure keeps Fireblocks' status.
 */
function failureRecord(transfer: Transfer, provider: "fireblocks" | "anchorage"): FailureRecord {
  if (transfer.phase === "failed" && transfer.reason === "policy") {
    return {
      error: custodyPolicyRefusalMessage(provider),
      providerData: { executionFailure: { code: "CUSTODY_POLICY_REFUSED" } },
    };
  }
  return { error: providerFailure(transfer, provider), providerData: {} };
}

/**
 * What a payment records when the provider refused to create its transfer. Every other failed
 * create may have been accepted and leaves the payment for recovery, which finds the transfer
 * by the payment's id.
 */
const CREATE_REFUSAL_MESSAGES = {
  credential:
    "Fireblocks refused this API user. Check the API user's permissions for this vault and transfer.",
  rate_limited:
    "Fireblocks is limiting requests for this workspace. Try the payment again shortly.",
  rejected:
    "Fireblocks rejected this transfer request. Check the destination and the workspace's transfer policy.",
} as const satisfies Record<ProviderRefusal, string>;

/**
 * Records a provider verdict on the payment. `detail` is false for the answer to a create, which
 * carries no settlement: only a read can settle a payment. A read already refused any
 * transaction that is not this payment's transfer.
 */
async function persistResult(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  transfer: Transfer,
  detail: boolean,
  now: number,
  proposal: CustodyProposalRow
): Promise<ProposalEventResult> {
  if (row.provider_reference && row.provider_reference !== transfer.providerId)
    throw conflict("Custody transaction identity changed");
  const settlement = detail && transfer.phase === "completed" ? transfer.settlement : null;
  if (settlement) {
    if (row.signature !== null && row.signature !== settlement.signature)
      throw conflict("Custody settlement signature changed");
    assertSettlement(row, settlement);
  }
  let fee: number | undefined;
  if (settlement?.networkFee && isSolFeeAsset(settlement.networkFee.asset)) {
    try {
      const lamports = parseDecimalAmount(settlement.networkFee.amount, 9);
      if (lamports <= BigInt(Number.MAX_SAFE_INTEGER)) fee = Number(lamports);
    } catch {
      /* An unavailable fee must not prevent recording a confirmed payment. */
    }
  }
  let phase: Extract<CustodyProposalEvent, { type: "observed" }>["phase"];
  let failure: FailureRecord | null = null;
  switch (transfer.phase) {
    case "completed":
      // Completion reported by a create answer settles nothing: the next read does.
      phase = settlement ? "completed" : "executing";
      break;
    case "failed":
    case "cancelled":
      phase = transfer.phase;
      failure = failureRecord(
        transfer,
        proposal.provider === "anchorage" ? "anchorage" : "fireblocks"
      );
      break;
    case "pending":
    case "executing":
      phase = transfer.phase;
      break;
    default: {
      const exhaustive: never = transfer;
      return exhaustive;
    }
  }
  // A terminal provider cancellation closes the refusal. Its acknowledgment alone never does.
  const refusal = proposal.state.refusal;
  if (failure && refusal && transfer.phase === "cancelled") failure.error = refusal.message;
  return applyProposalEvent(
    ledger,
    row,
    proposal,
    {
      type: "observed",
      at: new Date(now).toISOString(),
      phase,
      providerTransactionId: transfer.providerId,
      providerStatus: transfer.providerStatus,
      providerSubStatus: transfer.providerSubStatus,
    },
    {
      signature: settlement?.signature,
      fee,
      error: failure?.error ?? null,
      providerData: failure?.providerData,
    }
  );
}

async function currentRow(repo: PaymentsRepository, row: PaymentTransferRow) {
  const current = await repo.getTransferById({
    transferId: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
  });
  if (current === null) throw conflict("The proposal payment no longer exists");
  return current;
}

/** Exactly one create attempt per durable intent. Recovery never sends funds. */
export async function submitProposedTransfer(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  proposer: CustodyTransferProposer
): Promise<PaymentTransferRow> {
  const { repo } = ledger;
  if (
    !row.destination_address ||
    !row.amount ||
    !row.project_id ||
    !row.custody_wallet_id ||
    !row.source_address
  )
    throw badRequest("Incomplete payment intent");
  const now = Date.now();
  const claim = await ledger.audited(async (repo, proposals) => {
    const proposal = await ensureTransferProposal({ repo, proposals }, row, now);
    return applyProposalEventInTransaction(repo, proposals, row, proposal, {
      type: "submission_claimed",
      at: new Date(now).toISOString(),
    });
  });
  if (!claim.written) return claim.transfer;
  const claimed = claim.transfer;
  try {
    // The waist admits and re-reads the live credential before it sends; nothing captured at
    // prepare time is submitted.
    const result = await proposer.propose({
      externalId: row.id,
      intent: custodyTransferBindingSchema.parse(claim.proposal.binding),
      sourceAddress: row.source_address,
      destination: row.destination_address,
      amount: row.amount,
      memo: row.memo,
    });
    return (await persistResult(ledger, claimed, result, false, Date.now(), claim.proposal))
      .transfer;
  } catch (error) {
    if (error instanceof ProposalNotSentError) {
      // A refusal before submission is definitely unsent, unlike an ambiguous provider outcome.
      const refusal = error.cause;
      const message =
        refusal instanceof AppError
          ? refusal.toResponse().error.message
          : "Custody admission failed before submission";
      await recordSubmissionRefusal(
        ledger,
        claimed,
        claim.proposal,
        {
          type: "submission_refused",
          at: new Date().toISOString(),
          error: message,
        },
        {
          error: message,
          providerData: {
            executionFailure: {
              code: refusal instanceof AppError ? refusal.code : "INTERNAL_ERROR",
            },
          },
        }
      );
      throw refusal;
    }
    // Anything but a refusal may follow acceptance: keep the claim and recover by the payment's
    // id. Uncertainty is never permission to resend.
    if (error instanceof ProviderCallError && isProviderRefusal(error)) {
      const refused =
        proposer.provider === "anchorage"
          ? `Anchorage refused this withdrawal (${error.kind}). Check the key permissions, wallet, and trusted destination.`
          : CREATE_REFUSAL_MESSAGES[error.kind];
      return (
        await recordSubmissionRefusal(
          ledger,
          claimed,
          claim.proposal,
          {
            type: "submission_refused",
            at: new Date().toISOString(),
            error: refused,
          },
          { error: refused }
        )
      ).transfer;
    }
    getLogger().warn(
      { transferId: row.id, ...describeError(error) },
      "fireblocks_transfer_submission_outcome_unknown"
    );
    return currentRow(repo, row);
  }
}

/** Validates exact settlement before the shared transition; the read already refused any other transaction. */
export async function applyProposalObservation(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  result: Transfer | null,
  now: number,
  proposal: CustodyProposalRow
): Promise<ProposalEventResult> {
  if (result !== null) return persistResult(ledger, row, result, true, now, proposal);
  if (proposal.state.providerTransactionId !== null)
    getLogger().error(
      { transferId: row.id, fireblocksTransactionId: proposal.state.providerTransactionId },
      "fireblocks_known_transaction_missing"
    );
  const observation = await applyProposalEvent(
    ledger,
    row,
    proposal,
    {
      type: "observed_absent",
      at: new Date(now).toISOString(),
    },
    {
      error:
        "Fireblocks still has no transaction for this payment after 24 hours of recovery. Review the payment in Fireblocks before intentionally starting a new transfer.",
    }
  );
  if (observation.written && observation.proposal.state.providerPhase === "never_accepted") {
    getLogger().warn({ transferId: row.id }, "fireblocks_unaccepted_transfer_expired");
  }
  return observation;
}

/**
 * An overlapping older revision may already have verified and recorded settlement.
 * Consume only that terminal ledger proof, through the same transition/audit path,
 * so lost provider access cannot hide completion after a recorded refusal.
 */
export async function reconcileRecordedProposalOutcome(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  proposal: CustodyProposalRow,
  now: number
): Promise<ProposalEventResult | null> {
  if (proposal.provider !== "fireblocks") return null;
  if (row.status === "processing" || isTerminalCustodyProposalPhase(proposal.state.providerPhase))
    return null;
  const binding = custodyTransferBindingSchema.parse(proposal.binding);
  const legacyBinding = intentSchema.parse(row.provider_data.fireblocksTransfer);
  if (
    row.custody_wallet_id !== proposal.custody_wallet_id ||
    intentSchema.keyof().options.some((key) => binding[key] !== legacyBinding[key])
  ) {
    throw conflict("The recorded payment does not match the custody proposal binding");
  }
  const recorded = legacyFireblocksProposalState(row);
  const providerTransactionId = row.provider_reference;
  if (providerTransactionId === null || recorded.providerStatus === null) return null;
  let phase: Extract<CustodyProposalEvent, { type: "observed" }>["phase"];
  if (isSuccessfulPaymentTransferStatus(row.status)) {
    if (recorded.providerStatus !== "COMPLETED" || row.signature === null) return null;
    assertIsSignature(row.signature);
    phase = "completed";
  } else if (row.status === "failed" && isFireblocksTransactionFailed(recorded.providerStatus)) {
    phase = isFireblocksTransactionCancelled(recorded.providerStatus) ? "cancelled" : "failed";
  } else return null;
  return applyProposalEvent(
    ledger,
    row,
    proposal,
    {
      type: "observed",
      at: new Date(now).toISOString(),
      phase,
      providerTransactionId,
      providerStatus: recorded.providerStatus,
      providerSubStatus: recorded.providerSubStatus,
    },
    {
      signature: phase === "completed" ? (row.signature ?? undefined) : undefined,
      error: phase === "cancelled" ? (proposal.state.refusal?.message ?? row.error) : row.error,
    }
  );
}

/** Snapshot must precede the external read so a stale observation cannot win. */
export async function recordProposalObservation(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  result: Transfer | null,
  now: number,
  proposal: CustodyProposalRow
): Promise<PaymentTransferRow> {
  return (await applyProposalObservation(ledger, row, result, now, proposal)).transfer;
}

/** One leased read with no admission or cancellation capability; provider errors escape. */
export async function pollFireblocksTransfer(
  env: Env,
  ledger: ProposalLedger,
  row: PaymentTransferRow
): Promise<{ row: PaymentTransferRow; polled: boolean }> {
  const { repo } = ledger;
  if (
    !isFireblocksTransfer(row) ||
    row.status !== "processing" ||
    !row.project_id ||
    !row.custody_wallet_id
  )
    return { row, polled: false };
  const now = Date.now();
  try {
    await ensureTransferProposal(ledger, row, now);
  } catch (error) {
    // A malformed legacy row may have no proposal clock. Rotate its failed
    // attempt through the rollout marker so it cannot starve the status queue.
    await repo.updateTransfer({
      transferId: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      expectedStatus: "processing",
      providerData: { fireblocksLastPolledAt: new Date(now).toISOString() },
      updatedAt: new Date(now).toISOString(),
    });
    throw error;
  }
  const claimed = await ledger.proposals.claimForPoll({
    transferId: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    now: new Date(now).toISOString(),
    polledBefore: new Date(now - 15_000).toISOString(),
  });
  if (!claimed) return { row: await currentRow(repo, row), polled: false };
  // Poll claiming changes scheduling only, never the authority worker's clock.
  const intent = custodyTransferBindingSchema.parse(claimed.binding);
  const reader = await createOrgTransferProposalReader(
    env,
    row.organization_id,
    row.project_id,
    row.custody_wallet_id,
    { ...intent, sourceAddress: row.source_address }
  );
  const result = await reader.read(row.id, claimed.state.providerTransactionId);
  return {
    polled: true,
    row: await recordProposalObservation(ledger, row, result, now, claimed),
  };
}

/** Viewer reconciliation preserves the last known state during provider outages. */
export async function refreshFireblocksTransfer(
  env: Env,
  ledger: ProposalLedger,
  row: PaymentTransferRow
): Promise<PaymentTransferRow> {
  try {
    return (await pollFireblocksTransfer(env, ledger, row)).row;
  } catch (error) {
    getLogger().warn(
      { transferId: row.id, ...describeError(error) },
      "fireblocks_transfer_status_unavailable"
    );
    return currentRow(ledger.repo, row);
  }
}

/** Manual cleanup retains account-bound cancellation access after execution is disabled. */
export async function cancelPendingFireblocksTransfer(
  env: Env,
  ledger: ProposalLedger,
  row: PaymentTransferRow
): Promise<{ acknowledged: boolean; row: PaymentTransferRow }> {
  if (!isFireblocksTransfer(row) || !row.project_id || !row.custody_wallet_id)
    throw badRequest("Not a custody provider transfer");
  if (row.status !== "processing") return { acknowledged: false, row };
  const proposal = await ensureTransferProposal(ledger, row);
  const intent = custodyTransferBindingSchema.parse(proposal.binding);
  const canceller = await createOrgTransferProposalCanceller(
    env,
    row.organization_id,
    row.project_id,
    row.custody_wallet_id,
    { ...intent, sourceAddress: row.source_address }
  );
  // Setup failures surface before anything is claimed: nothing was sent, so the outcome is
  // certain and the operator can simply retry the cancellation.
  const access = await canceller.prepare();
  const { before, current } = await observeManualCancellation(ledger, row, proposal, (externalId) =>
    canceller.read(externalId, proposal.state.providerTransactionId)
  );
  if (!current.written || current.transfer.status !== "processing" || before.phase !== "pending")
    return { acknowledged: false, row: current.transfer };
  const requestedAt = new Date().toISOString();
  const requested = await ledger.repo.updateTransfer({
    transferId: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    expectedStatus: "processing",
    providerData: { fireblocksCancelRequestedAt: requestedAt },
    updatedAt: requestedAt,
  });
  if (requested === null) return { acknowledged: false, row: await currentRow(ledger.repo, row) };
  let acknowledged = false;
  try {
    acknowledged = await canceller.cancel(before.providerId, access);
  } catch (error) {
    getLogger().warn(
      { transferId: row.id, ...describeError(error) },
      "fireblocks_transfer_cancellation_unknown"
    );
  }
  try {
    // A fresh snapshot precedes the post-cancel read; observations never reuse a lost CAS.
    const expected = await ledger.proposals.getForTransfer({
      transferId: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
    });
    if (expected === null) throw conflict("The custody proposal no longer exists");
    const after = await canceller.read(row.id, expected.state.providerTransactionId);
    if (after !== null) {
      return {
        acknowledged,
        row: await recordProposalObservation(ledger, requested, after, Date.now(), expected),
      };
    }
  } catch (error) {
    getLogger().warn(
      { transferId: row.id, ...describeError(error) },
      "fireblocks_transfer_status_unavailable"
    );
  }
  return { acknowledged, row: await currentRow(ledger.repo, row) };
}

/** Retry a competing status write with a fresh read, never a stale observation. */
async function observeManualCancellation(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  proposal: CustodyProposalRow,
  read: (externalId: string) => Promise<Transfer | null>
): Promise<{ before: Transfer; current: ProposalEventResult }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await read(row.id);
    if (before === null)
      throw conflict("Custody proposal is unavailable; cancellation is unconfirmed");
    const current = await applyProposalObservation(ledger, row, before, Date.now(), proposal);
    if (
      current.written ||
      current.transfer.status !== "processing" ||
      !isCancellableCustodyProposalPhase(current.proposal.state.providerPhase)
    )
      return { before, current };
    row = current.transfer;
    proposal = current.proposal;
  }
  throw conflict("The proposal kept changing during cancellation. Retry the cancellation.");
}

/** A provider completion must prove the exact net recipient and decimal amount. */
function assertSettlement(row: PaymentTransferRow, settlement: TransferSettlement): void {
  const { amount, netAmount, requestedAmount } = settlement;
  if (
    settlement.destinationAddress === null ||
    settlement.destinationAddress !== row.destination_address ||
    !row.amount ||
    !amount ||
    !netAmount ||
    compareDecimalAmounts(amount, row.amount) !== 0 ||
    compareDecimalAmounts(netAmount, row.amount) !== 0 ||
    (requestedAmount !== null && compareDecimalAmounts(requestedAmount, row.amount) !== 0)
  )
    throw conflict("Custody settlement does not match the payment destination and amount");
}

/** A definite refusal proves the original call never sent, even after a 404 race. */
async function recordSubmissionRefusal(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  proposal: CustodyProposalRow,
  event: Extract<CustodyProposalEvent, { type: "submission_refused" }>,
  observation: { error: string; providerData?: Record<string, unknown> }
): Promise<ProposalEventResult> {
  const result = await applyProposalEvent(ledger, row, proposal, event, observation);
  if (result.written) return result;
  // Reapply only this definitive no-send proof, never a stale provider observation.
  // A fresh CAS and the reducer still reject any accepted or terminal outcome.
  return applyProposalEvent(ledger, result.transfer, result.proposal, event, observation);
}
