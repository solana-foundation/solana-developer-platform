import {
  CUSTODY_PROPOSAL_ACTIVE_PHASES,
  type CustodyProposalEvent,
  canRequestCustodyProposalCancellation,
  createCustodyProposalState,
  isTerminalCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import { fireblocksSigningPhase } from "@sdp/types/fireblocks";
import type { MovementId } from "@sdp/types/movements";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { conflict, notFound } from "@/lib/errors";
import {
  persistCustodyProposalTransition,
  STATE_COLUMNS,
  stateValues,
} from "./custody-proposal-lifecycle";
import {
  type LegacySigningProposal,
  lockLegacySigningProposal,
  projectLegacySigningProposal,
} from "./fireblocks-signing-legacy.repository";
import {
  type FireblocksProposalScope,
  type FireblocksSigningProposalRow,
  signingBindingSchema,
  signingProposalStatus,
  signingRow,
} from "./fireblocks-signing-proposal";

const ACTIVE_PHASES_SQL = CUSTODY_PROPOSAL_ACTIVE_PHASES.map((phase) => `'${phase}'`).join(", ");
export type SigningStopReason = "deadline_elapsed" | "operator_cancelled" | "request_ended";

/** Canonical sign-only storage. Legacy projection is removed after old revisions drain. */
export class FireblocksProposalsRepository {
  constructor(
    private readonly db: DatabaseClient,
    private readonly scope: FireblocksProposalScope
  ) {}

  async create(input: {
    connectionId: string;
    walletId: string;
    accountFingerprint: string;
    sourceAddress: string;
    operation: "RAW" | "PROGRAM_CALL";
    assetId: string;
    movement: MovementId;
    deadline: string;
    requestId: string | null;
  }): Promise<string> {
    const id = `fbp_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const binding = signingBindingSchema.parse({
      ...input,
      vaultAccountId: input.walletId.replace(/^fb_/, ""),
    });
    return this.db.transaction(async (tx) => {
      const inserted = await tx.queryOne(
        `INSERT INTO custody_proposals
         (id, organization_id, project_id, custody_wallet_id, kind, provider, binding,
          signing_deadline, movement, request_id, signing_origin,
          ${STATE_COLUMNS.join(", ")}, next_check_at, created_at, updated_at)
         SELECT ?, c.organization_id, c.project_id, w.id, 'sign_only', 'fireblocks', ?::jsonb,
           ?, ?, ?, 'request', ${STATE_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?
         FROM custody_wallets w JOIN custody_connections c ON c.id = w.custody_connection_id
         WHERE c.id = ? AND c.organization_id = ? AND c.project_id = ? AND w.wallet_id = ? AND c.provider = 'fireblocks'
         RETURNING *`,
        [
          id,
          JSON.stringify(binding),
          z.string().datetime().parse(input.deadline),
          input.movement,
          input.requestId,
          ...stateValues(createCustodyProposalState()),
          now,
          now,
          now,
          input.connectionId,
          this.scope.organizationId,
          this.scope.projectId,
          input.walletId,
        ]
      );
      if (!inserted) throw conflict("Fireblocks proposal wallet is unavailable");
      const row = await this.apply(tx, signingRow(inserted), {
        type: "submission_claimed",
        at: now,
      });
      await projectLegacySigningProposal(tx, row);
      return row.id;
    });
  }

  private async load(
    tx: DatabaseExecutor,
    id: string
  ): Promise<FireblocksSigningProposalRow | null> {
    // Every writer locks legacy before canonical, including an older API revision's update.
    const legacy = await lockLegacySigningProposal(tx, this.scope, id);
    let raw = await tx.queryOne(
      `SELECT * FROM custody_proposals WHERE id = ? AND organization_id = ? AND project_id = ?
       AND kind = 'sign_only' AND status = 'active' FOR UPDATE`,
      [id, this.scope.organizationId, this.scope.projectId]
    );
    if (!raw && legacy) raw = await this.adopt(tx, legacy);
    if (!raw) return null;
    let row = signingRow(raw);
    if (legacy) {
      if (
        legacy.cancel_requested_at !== null &&
        !isTerminalCustodyProposalPhase(row.state.providerPhase)
      ) {
        row = await this.stop(tx, row, "request_ended", legacy.cancel_requested_at);
      }
      if (
        legacy.provider_transaction_id !== null &&
        (row.state.providerTransactionId !== legacy.provider_transaction_id ||
          row.state.providerStatus !== legacy.status)
      ) {
        const observedAt = legacy.finished_at ?? legacy.updated_at;
        if (Date.parse(observedAt) >= Date.parse(row.signing_deadline))
          row = await this.stop(tx, row, "deadline_elapsed", row.signing_deadline);
        row = await this.apply(tx, row, {
          type: "observed",
          at: observedAt,
          phase: fireblocksSigningPhase(legacy.status),
          providerTransactionId: legacy.provider_transaction_id,
          providerStatus: legacy.status,
          providerSubStatus: null,
        });
      } else if (legacy.finished_at !== null && row.state.providerTransactionId === null) {
        row = await this.apply(tx, row, {
          type: "submission_refused",
          at: legacy.updated_at,
          error: "Provider never accepted signing request",
        });
      }
    }
    if (
      legacy &&
      (legacy.status !== signingProposalStatus(row) ||
        legacy.provider_transaction_id !== row.state.providerTransactionId ||
        legacy.cancel_requested_at !== (row.state.refusal?.at ?? null) ||
        legacy.updated_at > row.updated_at)
    )
      await projectLegacySigningProposal(tx, row);
    return row;
  }

  private async adopt(tx: DatabaseExecutor, legacy: LegacySigningProposal) {
    // Older rows did not record a movement or deadline. Preserve that provenance explicitly;
    // their conservative deadline is the old signing cap, never renewed by an observation.
    const inserted = await tx.queryOne(
      `INSERT INTO custody_proposals
       (id, organization_id, project_id, custody_wallet_id, kind, provider, binding,
        signing_deadline, movement, request_id, signing_origin,
        ${STATE_COLUMNS.join(", ")}, next_check_at, last_polled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'sign_only', 'fireblocks', ?::jsonb, ?, NULL, ?, 'legacy',
         ${STATE_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?, ?) RETURNING *`,
      [
        legacy.id,
        legacy.organization_id,
        legacy.project_id,
        legacy.custody_wallet_id,
        JSON.stringify({
          connectionId: legacy.connection_id,
          accountFingerprint: legacy.account_fingerprint,
          vaultAccountId: legacy.vault_account_id,
          sourceAddress: legacy.source_address,
          assetId: legacy.asset_id,
          operation: legacy.operation,
        }),
        new Date(Date.parse(legacy.created_at) + 90_000).toISOString(),
        legacy.request_id,
        ...stateValues(createCustodyProposalState()),
        legacy.created_at,
        legacy.last_polled_at,
        legacy.created_at,
        legacy.updated_at,
      ]
    );
    if (!inserted) throw conflict("Legacy signing proposal could not be adopted");
    return inserted;
  }

  private async apply(
    tx: DatabaseExecutor,
    row: FireblocksSigningProposalRow,
    event: CustodyProposalEvent
  ) {
    if (
      event.type === "observed" &&
      row.state.providerTransactionId !== null &&
      row.state.providerTransactionId !== event.providerTransactionId
    )
      throw conflict("Fireblocks proposal identity changed");
    const result = await persistCustodyProposalTransition(tx, {
      id: row.id,
      ...this.scope,
      kind: "sign_only",
      expectedVersion: row.version,
      state: row.state,
      event,
    });
    // A terminal observation or duplicate cleanup cannot reopen a completed request.
    return result ? signingRow(result.row) : row;
  }

  private stop(
    tx: DatabaseExecutor,
    row: FireblocksSigningProposalRow,
    reason: SigningStopReason,
    at: string
  ) {
    return this.apply(tx, row, {
      type: "admission_refused",
      at,
      reason,
      message:
        reason === "deadline_elapsed"
          ? "The signing deadline elapsed"
          : "The signing request was cancelled",
    });
  }

  private async change<T>(
    id: string,
    work: (
      tx: DatabaseExecutor,
      row: FireblocksSigningProposalRow
    ) => Promise<{ row: FireblocksSigningProposalRow; result: T }>
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const current = await this.load(tx, id);
      if (!current) throw notFound("Fireblocks proposal");
      const { row, result } = await work(tx, current);
      await projectLegacySigningProposal(tx, row);
      return result;
    });
  }

  get(id: string): Promise<FireblocksSigningProposalRow | null> {
    return this.db.transaction((tx) => this.load(tx, id));
  }
  async require(id: string): Promise<FireblocksSigningProposalRow> {
    const row = await this.get(id);
    if (!row) throw notFound("Fireblocks proposal");
    return row;
  }

  async list(walletId: string, offset: number): Promise<FireblocksSigningProposalRow[]> {
    // Merge identifiers only during rollout, then load every lifecycle from canonical storage.
    // Page before adoption so direct links to later pages cannot skip unadopted history.
    const rows = await this.db.queryMany<{ id: string }>(
      `SELECT id FROM (
        SELECT id, created_at FROM custody_proposals WHERE organization_id = ? AND project_id = ?
          AND custody_wallet_id = ? AND kind = 'sign_only' AND status = 'active'
        UNION ALL
        SELECT sp.id, sp.created_at FROM fireblocks_signing_proposals sp
          WHERE sp.organization_id = ? AND sp.project_id = ? AND sp.custody_wallet_id = ?
            AND NOT EXISTS (SELECT 1 FROM custody_proposals cp WHERE cp.id = sp.id)
       ) proposals ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`,
      [
        this.scope.organizationId,
        this.scope.projectId,
        walletId,
        this.scope.organizationId,
        this.scope.projectId,
        walletId,
        offset,
      ]
    );
    return Promise.all(rows.map(({ id }) => this.require(id)));
  }

  /** Cancellation and signature delivery serialize on the same row and lifecycle CAS. */
  observe(id: string, providerId: string, status: string): Promise<boolean> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      const stopped =
        Date.parse(at) >= Date.parse(current.signing_deadline)
          ? await this.stop(tx, current, "deadline_elapsed", at)
          : current;
      const row = await this.apply(tx, stopped, {
        type: "observed",
        at,
        phase: fireblocksSigningPhase(status),
        providerTransactionId: providerId,
        providerStatus: status,
        providerSubStatus: null,
      });
      return {
        row,
        result:
          row.state.authorizationState === "authorized" && row.state.providerStatus === status,
      };
    });
  }

  /** Only an authenticated absence can close an unaccepted request. */
  failUnaccepted(id: string): Promise<boolean> {
    return this.change(id, async (tx, current) => {
      const row = await this.apply(tx, current, {
        type: "submission_refused",
        at: new Date().toISOString(),
        error: "Provider never accepted signing request",
      });
      return { row, result: row.version !== current.version };
    });
  }

  requestCancellation(id: string, reason: SigningStopReason): Promise<boolean> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      const row = await this.stop(
        tx,
        current,
        Date.parse(at) >= Date.parse(current.signing_deadline) ? "deadline_elapsed" : reason,
        at
      );
      return { row, result: !isTerminalCustodyProposalPhase(row.state.providerPhase) };
    });
  }

  expire(id: string): Promise<void> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      const row =
        Date.parse(at) >= Date.parse(current.signing_deadline)
          ? await this.stop(tx, current, "deadline_elapsed", at)
          : current;
      return { row, result: undefined };
    });
  }

  claimCancellation(id: string): Promise<FireblocksSigningProposalRow | null> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      if (!canRequestCustodyProposalCancellation(current.state, at))
        return { row: current, result: null };
      const row = await this.apply(tx, current, { type: "cancel_requested", at });
      return { row, result: row.version === current.version ? null : row };
    });
  }

  recordCancellation(
    id: string,
    attempt: number,
    outcome: "cancel_accepted" | "cancel_declined" | "cancel_ambiguous"
  ): Promise<void> {
    return this.change(id, async (tx, current) => {
      const row =
        current.state.cancelAttempt === attempt
          ? await this.apply(tx, current, { type: outcome, at: new Date().toISOString() })
          : current;
      return { row, result: undefined };
    });
  }

  async claimPoll(id: string): Promise<boolean> {
    await this.require(id);
    return (
      (await this.db.queryOne(
        `UPDATE custody_proposals SET last_polled_at = ?, updated_at = ?
       WHERE id = ? AND organization_id = ? AND project_id = ? AND kind = 'sign_only'
         AND status = 'active' AND provider_phase IN (${ACTIVE_PHASES_SQL})
         AND (last_polled_at IS NULL OR last_polled_at < ?) RETURNING id`,
        [
          new Date().toISOString(),
          new Date().toISOString(),
          id,
          this.scope.organizationId,
          this.scope.projectId,
          new Date(Date.now() - 15_000).toISOString(),
        ]
      )) !== null
    );
  }
}
