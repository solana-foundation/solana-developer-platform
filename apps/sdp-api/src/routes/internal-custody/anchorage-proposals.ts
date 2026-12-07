import { canCancelCustodyTransferProposal } from "@sdp/types/custody-proposals";
import { Hono } from "hono";
import { getDb } from "@/db/client";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import { getAuth, requireProjectId, walletAccessAllows } from "@/lib/auth";
import { notFound } from "@/lib/errors";
import { success } from "@/lib/response";
import { type AuthorizeInput, authorize, getAuthorized } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { requireAction } from "@/middleware/require-action";
import { validateParams, validateQuery } from "@/middleware/validate";
import type { AppContext } from "@/routes/custody/context";
import { getPaymentsRepository, requestProposalLedger } from "@/routes/payments/context";
import { AuditService } from "@/services/audit.service";
import {
  cancelPendingFireblocksTransfer,
  refreshFireblocksTransfer,
} from "@/services/payments/fireblocks-transfer";
import type { Env } from "@/types/env";
import {
  cancelAnchorageProposalParams,
  listAnchorageProposalsSchema,
} from "./anchorage-proposal-schemas";

const quota = { name: "anchorage-proposals", actorMax: 10, orgMax: 30 };
function scope(c: AppContext) {
  return { organizationId: getAuth(c).organizationId, projectId: requireProjectId(c) };
}
async function authorizeWallet(c: AppContext, walletId: string) {
  const owned = await getDb(c.env).queryOne<{ id: string }>(
    `SELECT w.id FROM custody_wallets w JOIN custody_connections cc ON cc.id = w.custody_connection_id WHERE w.id = ? AND cc.organization_id = ? AND cc.project_id = ? AND cc.provider = 'anchorage'`,
    [walletId, scope(c).organizationId, scope(c).projectId]
  );
  if (!owned || !walletAccessAllows(getAuth(c).walletAccess, owned.id))
    throw notFound("Anchorage wallet");
}
async function summary(c: AppContext, row: PaymentTransferRow) {
  const proposal = await requestProposalLedger(c).proposals.getForTransfer({
    ...scope(c),
    transferId: row.id,
  });
  if (proposal?.provider !== "anchorage") throw notFound("Anchorage proposal");
  return {
    id: row.id,
    kind: "transfer" as const,
    operation: "TRANSFER",
    status: proposal.state.providerStatus ?? "SUBMITTING",
    transactionId: row.provider_reference,
    createdAt: row.created_at,
    cancellationRequestedAt: proposal.state.cancelRequestedAt,
    canCancel: row.status === "processing" && canCancelCustodyTransferProposal(proposal.state),
  };
}
async function authorizeCancellation(c: AppContext, input: AuthorizeInput) {
  const { proposalId } = cancelAnchorageProposalParams.parse(input.params);
  const row = await getPaymentsRepository(c).getTransferById({
    ...scope(c),
    transferId: proposalId,
  });
  if (!row?.custody_wallet_id) throw notFound("Anchorage proposal");
  await authorizeWallet(c, row.custody_wallet_id);
  await summary(c, row);
  return row;
}
export const anchorageProposals = new Hono<{ Bindings: Env }>();
anchorageProposals.get(
  "/proposals",
  requireAction("wallets.configure"),
  validateQuery(listAnchorageProposalsSchema),
  meteredQuota(quota),
  async (c) => {
    const query = listAnchorageProposalsSchema.parse(c.req.query());
    await authorizeWallet(c, query.walletId);
    c.header("Cache-Control", "no-store");
    const rows = await getDb(c.env).queryMany<{ id: string }>(
      `SELECT payment_transfer_id AS id FROM custody_proposals WHERE organization_id = ? AND project_id = ? AND custody_wallet_id = ? AND provider = 'anchorage' AND kind = 'transfer' ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`,
      [scope(c).organizationId, scope(c).projectId, query.walletId, query.offset]
    );
    const proposals = [];
    for (const { id } of rows.slice(0, 20)) {
      const row = await getPaymentsRepository(c).getTransferById({ ...scope(c), transferId: id });
      if (row)
        proposals.push(
          await summary(c, await refreshFireblocksTransfer(c.env, requestProposalLedger(c), row))
        );
    }
    return success(c, { proposals, hasMore: rows.length > 20 });
  }
);
anchorageProposals.post(
  "/proposals/transfer/:proposalId/cancel",
  requireAction("wallets.configure"),
  validateParams(cancelAnchorageProposalParams),
  authorize(authorizeCancellation),
  idempotent({ key: "required", serverErrors: "store" }),
  meteredQuota(quota),
  async (c) => {
    const row = getAuthorized<PaymentTransferRow>(c);
    const audit = new AuditService(getDb(c.env));
    const intent = await audit.beginCritical(c, {
      ...scope(c),
      action: "revoke",
      resourceType: "signing_request",
      resourceId: row.id,
      metadata: { event: "anchorage_manual_cancellation_requested", kind: "transfer" },
    });
    const result = await cancelPendingFireblocksTransfer(
      c.env,
      requestProposalLedger(c, audit),
      row
    );
    const proposal = await summary(c, result.row);
    await audit.completeCritical(c, intent, {
      metadata: {
        event: "anchorage_manual_cancellation_result",
        acknowledged: result.acknowledged,
        status: proposal.status,
      },
    });
    return success(c, { acknowledged: result.acknowledged, proposal });
  }
);
