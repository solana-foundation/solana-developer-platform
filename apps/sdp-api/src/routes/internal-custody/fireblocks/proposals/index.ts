import {
  canCancelCustodySigningProposal,
  isCancellableCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import type { FireblocksProposalSummary } from "@sdp/types/fireblocks";
import { Hono } from "hono";
import { z } from "zod";
import { getDb } from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import {
  type FireblocksSigningProposalRow,
  signingProposalStatus,
} from "@/db/repositories/fireblocks-signing-proposal";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import { getAuth, requireProjectId, walletAccessAllows } from "@/lib/auth";
import { conflict, notFound } from "@/lib/errors";
import { success } from "@/lib/response";
import { type AuthorizeInput, authorize, getAuthorized } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { requireAction } from "@/middleware/require-action";
import { validateParams, validateQuery } from "@/middleware/validate";
import type { AppContext } from "@/routes/custody/context";
import { getPaymentsRepository, requestProposalLedger } from "@/routes/payments/context";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import {
  cancelFireblocksSigningProposal,
  pollFireblocksSigningProposal,
  readFireblocksSigningProposal,
} from "@/services/custody/fireblocks-proposal-reconciliation";
import {
  cancelPendingFireblocksTransfer,
  isFireblocksTransfer,
  refreshFireblocksTransfer,
} from "@/services/payments/fireblocks-transfer";
import type { Env } from "@/types/env";

import { cancelFireblocksProposalParams, listFireblocksProposalsSchema } from "./schemas";

function scope(c: AppContext) {
  return { organizationId: getAuth(c).organizationId, projectId: requireProjectId(c) };
}

/** Proposal reads fan out to provider refreshes and cancels reach Fireblocks; one shared budget. */
const FIREBLOCKS_PROPOSALS_QUOTA = { name: "fireblocks-proposals", actorMax: 10, orgMax: 30 };
function proposals(c: AppContext) {
  return new FireblocksProposalsRepository(getDb(c.env), scope(c));
}

async function authorizeWallet(c: AppContext, walletId: string): Promise<void> {
  const auth = getAuth(c);
  const owned = await getDb(c.env).queryOne<{ id: string }>(
    `SELECT w.id FROM custody_wallets w JOIN custody_connections cc ON cc.id = w.custody_connection_id
     WHERE w.id = ? AND cc.organization_id = ? AND cc.project_id = ? AND cc.provider = 'fireblocks'`,
    [walletId, auth.organizationId, requireProjectId(c)]
  );
  if (!owned || !walletAccessAllows(auth.walletAccess, owned.id))
    throw notFound("Fireblocks wallet");
}

function signingSummary(row: FireblocksSigningProposalRow): FireblocksProposalSummary {
  return {
    id: row.id,
    kind: "signing",
    operation: row.binding.operation,
    status: signingProposalStatus(row),
    transactionId: row.state.providerTransactionId,
    createdAt: row.created_at,
    cancellationRequestedAt: row.state.refusal?.at ?? null,
    canCancel: canCancelCustodySigningProposal(row.state),
  };
}
const cancellationRequestedAtSchema = z.iso.datetime();

async function transferSummary(
  c: AppContext,
  row: PaymentTransferRow
): Promise<FireblocksProposalSummary> {
  const proposal = await requestProposalLedger(c).proposals.getForTransfer({
    ...scope(c),
    transferId: row.id,
  });
  const cancellationRequestedAt = [
    proposal?.state.cancelRequestedAt,
    row.provider_data.fireblocksCancelRequestedAt,
  ].reduce<string | null>((latest, candidate) => {
    const parsed = cancellationRequestedAtSchema.safeParse(candidate);
    if (!parsed.success) return latest;
    return latest === null || Date.parse(parsed.data) > Date.parse(latest) ? parsed.data : latest;
  }, null);
  const status =
    typeof row.provider_data.fireblocksStatus === "string"
      ? row.provider_data.fireblocksStatus
      : "SUBMITTING";
  return {
    id: row.id,
    kind: "transfer",
    operation: "TRANSFER",
    status,
    transactionId: row.provider_reference,
    createdAt: row.created_at,
    cancellationRequestedAt,
    canCancel:
      row.status === "processing" &&
      proposal !== null &&
      (proposal.state.providerPhase === "unsent" ||
        isCancellableCustodyProposalPhase(proposal.state.providerPhase)),
  };
}

async function refreshSigning(c: AppContext, row: FireblocksSigningProposalRow) {
  try {
    return (await pollFireblocksSigningProposal(c.env, proposals(c), row)).row;
  } catch (error) {
    getLogger().warn(
      { proposalId: row.id, ...describeError(error) },
      "fireblocks_proposal_status_unavailable"
    );
    return proposals(c).require(row.id);
  }
}

type Cancellation =
  | { kind: "signing"; row: FireblocksSigningProposalRow }
  | { kind: "transfer"; row: PaymentTransferRow };
async function authorizeCancellation(c: AppContext, input: AuthorizeInput): Promise<Cancellation> {
  const { kind, proposalId } = cancelFireblocksProposalParams.parse(input.params);
  if (kind === "signing") {
    const row = await proposals(c).require(proposalId);
    await authorizeWallet(c, row.custody_wallet_id);
    return { kind, row };
  }
  const row = await getPaymentsRepository(c).getTransferById({
    ...scope(c),
    transferId: proposalId,
  });
  if (!row?.custody_wallet_id || !isFireblocksTransfer(row)) throw notFound("Fireblocks proposal");
  await authorizeWallet(c, row.custody_wallet_id);
  return { kind, row };
}
async function cancelSigning(c: AppContext, row: FireblocksSigningProposalRow) {
  const repo = proposals(c);
  if (!(await repo.requestCancellation(row.id, "operator_cancelled")))
    return { acknowledged: false, proposal: signingSummary(await repo.require(row.id)) };
  // Refusal precedes provider reads: a late signature must never reach the broadcaster.
  const before = await readFireblocksSigningProposal(c.env, repo, row);
  if (!before) throw conflict("Fireblocks proposal is unavailable; cancellation is unconfirmed");
  const { attempted, acknowledged } = await cancelFireblocksSigningProposal(c.env, repo, row.id);
  if (attempted)
    try {
      await readFireblocksSigningProposal(c.env, repo, await repo.require(row.id));
    } catch (error) {
      getLogger().warn(
        { proposalId: row.id, ...describeError(error) },
        "fireblocks_proposal_status_unavailable"
      );
    }
  return { acknowledged, proposal: signingSummary(await proposals(c).require(row.id)) };
}

export const fireblocksProposals = new Hono<{ Bindings: Env }>();
fireblocksProposals.get(
  "/proposals",
  requireAction("wallets.configure"),
  validateQuery(listFireblocksProposalsSchema),
  meteredQuota(FIREBLOCKS_PROPOSALS_QUOTA),
  async (c) => {
    const query = listFireblocksProposalsSchema.parse(c.req.query());
    await authorizeWallet(c, query.walletId);
    c.header("Cache-Control", "no-store");
    if (query.kind === "signing") {
      const rows = await proposals(c).list(query.walletId, query.offset);
      // Bounded provider reads, sequential here to respect workspace rate limits; leases share concurrent reads.
      const items: FireblocksProposalSummary[] = [];
      for (const row of rows.slice(0, 20)) items.push(signingSummary(await refreshSigning(c, row)));
      return success(c, { proposals: items, hasMore: rows.length > 20 });
    }
    // PRO-2520 retains only the identifier fallback for unadopted native history.
    const ids = await getDb(c.env).queryMany<{ id: string }>(
      `SELECT id FROM (
        SELECT payment_transfer_id AS id, created_at FROM custody_proposals
          WHERE organization_id = ? AND project_id = ? AND custody_wallet_id = ?
            AND kind = 'transfer' AND provider = 'fireblocks' AND status = 'active'
        UNION ALL
        SELECT pt.id, pt.created_at FROM payment_transfers pt
          WHERE pt.organization_id = ? AND pt.project_id = ? AND pt.custody_wallet_id = ?
            AND jsonb_exists(pt.provider_data, 'fireblocksTransfer')
            AND NOT EXISTS (SELECT 1 FROM custody_proposals cp WHERE cp.payment_transfer_id = pt.id)
       ) proposals ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`,
      [
        scope(c).organizationId,
        scope(c).projectId,
        query.walletId,
        scope(c).organizationId,
        scope(c).projectId,
        query.walletId,
        query.offset,
      ]
    );
    const repo = getPaymentsRepository(c);
    const items: FireblocksProposalSummary[] = [];
    for (const { id } of ids.slice(0, 20)) {
      const row = await repo.getTransferById({ ...scope(c), transferId: id });
      if (row)
        items.push(
          await transferSummary(
            c,
            await refreshFireblocksTransfer(c.env, requestProposalLedger(c), row)
          )
        );
    }
    return success(c, { proposals: items, hasMore: ids.length > 20 });
  }
);
fireblocksProposals.post(
  "/proposals/:kind/:proposalId/cancel",
  requireAction("wallets.configure"),
  validateParams(cancelFireblocksProposalParams),
  authorize(authorizeCancellation),
  idempotent({ key: "required", serverErrors: "store" }),
  // After idempotency: a replay answers from its record and a 429 is never stored under the key.
  meteredQuota(FIREBLOCKS_PROPOSALS_QUOTA),
  async (c) => {
    const authorized = getAuthorized<Cancellation>(c);
    const audit = new AuditService(getDb(c.env));
    const intent = await audit.beginCritical(c, {
      ...scope(c),
      action: "revoke",
      resourceType: "signing_request",
      resourceId: authorized.row.id,
      metadata: { event: "fireblocks_manual_cancellation_requested", kind: authorized.kind },
    });
    const result =
      authorized.kind === "signing"
        ? await cancelSigning(c, authorized.row)
        : await cancelPendingFireblocksTransfer(
            c.env,
            requestProposalLedger(c, audit),
            authorized.row
          ).then(async ({ acknowledged, row }) => ({
            acknowledged,
            proposal: await transferSummary(c, row),
          }));
    await audit.completeCritical(c, intent, {
      metadata: {
        event: "fireblocks_manual_cancellation_result",
        acknowledged: result.acknowledged,
        status: result.proposal.status,
      },
    });
    return success(c, result);
  }
);
