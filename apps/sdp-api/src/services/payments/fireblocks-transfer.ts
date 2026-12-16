import {
  isProviderRefusal,
  ProviderCallError,
  type ProviderRefusal,
  type Transfer,
  type TransferSettlement,
} from "@sdp/custody/outcome";
import { compareDecimalAmounts } from "@sdp/solana/amount";
import {
  type CustodyProposalEvent,
  isCancellableCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import { getDb } from "@/db/client";
import type { CustodyProposalRow } from "@/db/repositories/custody-proposals.repository";
import type {
  FireblocksPaymentTransferRow,
  PaymentsRepository,
  PaymentTransferRow,
} from "@/db/repositories/payments.repository";
import {
  AppError,
  badRequest,
  conflict,
  custodyPolicyRefusalMessage,
  internalError,
} from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import {
  type CustodyTransferProposer,
  ProposalNotSentError,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import type { Env } from "@/types/env";
import {
  applyProposalEvent,
  applyProposalEventInTransaction,
  type ProposalEventResult,
  type ProposalLedger,
} from "./custody-proposal-ledger";
import {
  fireblocksProposalBindingSchema,
  transferBindingSchema,
} from "./fireblocks-proposal-binding";

export async function transferProposal(
  ledger: Pick<ProposalLedger, "proposals">,
  row: PaymentTransferRow
): Promise<CustodyProposalRow> {
  if (!row.project_id) throw internalError("A Fireblocks transfer has no project");
  const proposal = await ledger.proposals.getForTransfer({
    transferId: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
  });
  // Written in the same statement as the transfer, so a missing one is a broken invariant.
  if (!proposal) throw internalError("A Fireblocks transfer has no custody proposal");
  const binding = transferBindingSchema.parse(proposal.binding);
  if (binding.provider !== proposal.provider || row.proposal?.provider !== proposal.provider)
    throw conflict("The transfer provider changed");
  return proposal;
}

export function isFireblocksTransfer(row: PaymentTransferRow): row is FireblocksPaymentTransferRow {
  return row.proposal?.provider === "fireblocks";
}

function providerFailure(transfer: Transfer): string {
  const subStatus = transfer.providerSubStatus === null ? "" : ` (${transfer.providerSubStatus})`;
  const next =
    transfer.providerStatus === "BLOCKED"
      ? " Check this transfer's approval and destination rules in Fireblocks."
      : " Review this transaction in Fireblocks.";
  return `Fireblocks ${transfer.providerStatus}${subStatus}.${next}`;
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
function failureRecord(transfer: Transfer): FailureRecord {
  if (transfer.phase === "failed" && transfer.reason === "policy") {
    return {
      error: custodyPolicyRefusalMessage("fireblocks"),
      providerData: { executionFailure: { code: "CUSTODY_POLICY_REFUSED" } },
    };
  }
  return { error: providerFailure(transfer), providerData: {} };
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
  refused_by_proxy:
    "SDP could not send this transfer to Fireblocks. Try the payment again shortly.",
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
    throw conflict("Fireblocks transaction identity changed");
  const settlement = detail && transfer.phase === "completed" ? transfer.settlement : null;
  if (settlement) {
    if (row.signature !== null && row.signature !== settlement.signature)
      throw conflict("Fireblocks settlement signature changed");
    assertSettlement(row, settlement);
  }
  let fee: number | undefined;
  // An unavailable fee must not prevent recording a confirmed payment.
  const lamports = settlement ? settlement.networkFeeLamports : null;
  if (lamports !== null && lamports <= BigInt(Number.MAX_SAFE_INTEGER)) fee = Number(lamports);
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
      failure =
        proposal.provider === "privy"
          ? {
              error:
                "Privy transfer " +
                transfer.providerStatus +
                ". Review the intent in Privy Approvals.",
              providerData: {},
            }
          : failureRecord(transfer);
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
    const proposal = await transferProposal({ proposals }, row);
    if (proposal.provider !== proposer.provider) throw conflict("The payment proposer changed");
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
      intent: transferBindingSchema.parse(claim.proposal.binding),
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
          : "Fireblocks admission failed before submission";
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
        proposer.provider === "privy"
          ? "The Privy approval request was refused. Check the wallet owner and reviewer quorum."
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

/**
 * Both claimForPoll and claimDue exclude new unsent rows during the submission grace.
 * An expired unsent snapshot proves nobody acquired the durable submission claim.
 * Only this exact version may close. Never retry the refusal over a concurrent claim.
 */
export function closeUnclaimedTransfer(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  snapshot: CustodyProposalRow
) {
  const error = "The transfer was never submitted for approval.";
  return applyProposalEvent(
    ledger,
    row,
    snapshot,
    { type: "submission_refused", at: new Date().toISOString(), error },
    { error }
  );
}

/** One leased read with no admission or cancellation capability; provider errors escape. */
export async function pollFireblocksTransfer(
  env: Env,
  ledger: ProposalLedger,
  row: PaymentTransferRow
): Promise<{ row: PaymentTransferRow; polled: boolean }> {
  const { repo } = ledger;
  if (
    (row.proposal?.provider !== "privy" && !isFireblocksTransfer(row)) ||
    row.status !== "processing" ||
    !row.project_id ||
    !row.custody_wallet_id
  )
    return { row, polled: false };
  const now = Date.now();
  await transferProposal(ledger, row);
  const claimed = await ledger.proposals.claimForPoll({
    transferId: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    now: new Date(now).toISOString(),
    polledBefore: new Date(now - 15_000).toISOString(),
  });
  if (!claimed) return { row: await currentRow(repo, row), polled: false };
  if (claimed.provider === "privy" && claimed.state.providerPhase === "unsent") {
    const closed = await closeUnclaimedTransfer(ledger, row, claimed);
    return { row: closed.transfer, polled: false };
  }
  // Poll claiming changes scheduling only, never the authority worker's clock.
  const intent = transferBindingSchema.parse(claimed.binding);
  const custody = new CustodyRuntimeTargets(getDb(env), env);
  const reader = await custody.proposalReader(
    {
      organizationId: row.organization_id,
      projectId: row.project_id,
      custodyWalletId: row.custody_wallet_id,
    },
    {
      ...intent,
      sourceAddress: row.source_address,
      providerId: claimed.state.providerTransactionId ?? undefined,
      amount: row.amount ?? undefined,
      destinationAddress: row.destination_address ?? undefined,
    }
  );
  const result = await reader.read(row.id);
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
    throw badRequest("Not a Fireblocks transfer");
  if (row.status !== "processing") return { acknowledged: false, row };
  const proposal = await transferProposal(ledger, row);
  const intent = fireblocksProposalBindingSchema.parse(proposal.binding);
  const custody = new CustodyRuntimeTargets(getDb(env), env);
  const canceller = await custody.proposalCanceller(
    {
      organizationId: row.organization_id,
      projectId: row.project_id,
      custodyWalletId: row.custody_wallet_id,
    },
    { ...intent, sourceAddress: row.source_address }
  );
  // Setup failures surface before anything is claimed: nothing was sent, so the outcome is
  // certain and the operator can simply retry the cancellation.
  const access = await canceller.prepare();
  const { before, current } = await observeManualCancellation(ledger, row, proposal, (externalId) =>
    canceller.read(externalId)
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
    const after = await canceller.read(row.id);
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
      throw conflict("Fireblocks proposal is unavailable; cancellation is unconfirmed");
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
    throw conflict("Fireblocks settlement does not match the payment destination and amount");
}

/** Fails a proposing payment whose submission was never claimed: nothing reached the provider. */
export async function refuseUnsentTransfer(
  ledger: ProposalLedger,
  row: PaymentTransferRow,
  observation: { error: string; providerData: Record<string, unknown> }
): Promise<PaymentTransferRow> {
  const proposal = await transferProposal(ledger, row);
  const event = {
    type: "submission_refused",
    at: new Date().toISOString(),
    error: observation.error,
  } as const;
  return (await recordSubmissionRefusal(ledger, row, proposal, event, observation)).transfer;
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
