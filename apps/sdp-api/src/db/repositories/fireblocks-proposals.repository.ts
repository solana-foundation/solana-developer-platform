import type { ProposalStatus } from "@sdp/custody/provider";
import {
  type CustodyProposalEvent,
  canRequestCustodyProposalCancellation,
  createCustodyProposalState,
  isTerminalCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import type { MovementId } from "@sdp/types/movements";
import { isStoredDeadlineReached, timestampInputSchema } from "@sdp/types/timestamps";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { rowColumns } from "@/db/row-columns";
import { conflict, notFound } from "@/lib/errors";
import {
  ACTIVE_PHASES_SQL,
  persistCustodyProposalTransition,
  STATE_COLUMNS,
  stateValues,
} from "./custody-proposal-lifecycle";
import {
  type FireblocksProposalScope,
  type FireblocksSigningProposalRow,
  type SigningStopReason,
  signingBindingSchema,
  signingRow,
  signingStopMessage,
} from "./fireblocks-signing-proposal";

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
    operation: "PROGRAM_CALL";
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
      // The share lock waits out a deleted organization's secret retirement,
      // which holds the Connection while it checks for in-flight work, and then
      // re-reads its status: a proposal either commits before that check sees
      // it or finds the Connection deactivated.
      const inserted = await tx.queryOne(
        `INSERT INTO custody_proposals
         (id, organization_id, project_id, custody_wallet_id, kind, provider, binding,
          signing_deadline, movement, request_id, signing_origin,
          ${STATE_COLUMNS.join(", ")}, next_check_at, created_at, updated_at)
         SELECT ?, c.organization_id, c.project_id, w.id, 'sign_only', 'fireblocks', ?::jsonb,
           ?, ?, ?, 'request', ${STATE_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?
         FROM custody_wallets w JOIN custody_connections c ON c.id = w.custody_connection_id
         WHERE c.id = ? AND c.organization_id = ? AND c.project_id = ? AND w.wallet_id = ? AND c.provider = 'fireblocks'
           AND c.status <> 'deactivated'
         FOR SHARE OF c
         RETURNING ${rowColumns("custody_proposals")}`,
        [
          id,
          JSON.stringify(binding),
          timestampInputSchema.parse(input.deadline),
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
      return row.id;
    });
  }

  private async load(
    tx: DatabaseExecutor,
    id: string
  ): Promise<FireblocksSigningProposalRow | null> {
    const raw = await tx.queryOne(
      `SELECT ${rowColumns("custody_proposals")} FROM custody_proposals WHERE id = ? AND organization_id = ? AND project_id = ?
       AND kind = 'sign_only' AND status = 'active' FOR UPDATE`,
      [id, this.scope.organizationId, this.scope.projectId]
    );
    return raw ? signingRow(raw) : null;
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
      message: signingStopMessage(reason),
    });
  }

  private change<T>(
    id: string,
    work: (tx: DatabaseExecutor, row: FireblocksSigningProposalRow) => Promise<T>
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const current = await this.load(tx, id);
      if (!current) throw notFound("Fireblocks proposal");
      return work(tx, current);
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
    const rows = await this.db.queryMany<Record<string, unknown>>(
      `SELECT ${rowColumns("custody_proposals")} FROM custody_proposals WHERE organization_id = ? AND project_id = ?
        AND custody_wallet_id = ? AND kind = 'sign_only' AND status = 'active'
       ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`,
      [this.scope.organizationId, this.scope.projectId, walletId, offset]
    );
    return rows.map(signingRow);
  }

  /** Cancellation and signature delivery serialize on the same row and lifecycle CAS. */
  observe(id: string, status: ProposalStatus): Promise<boolean> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      const stopped = isStoredDeadlineReached(current.signing_deadline, Date.parse(at))
        ? await this.stop(tx, current, "deadline_elapsed", at)
        : current;
      const row = await this.apply(tx, stopped, {
        type: "observed",
        at,
        phase: status.phase,
        providerTransactionId: status.providerId,
        providerStatus: status.providerStatus,
        providerSubStatus: null,
      });
      return (
        row.state.authorizationState === "authorized" &&
        row.state.providerStatus === status.providerStatus
      );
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
      return row.version !== current.version;
    });
  }

  requestCancellation(id: string, reason: SigningStopReason): Promise<boolean> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      const row = await this.stop(
        tx,
        current,
        isStoredDeadlineReached(current.signing_deadline, Date.parse(at))
          ? "deadline_elapsed"
          : reason,
        at
      );
      return !isTerminalCustodyProposalPhase(row.state.providerPhase);
    });
  }

  withholdSignature(id: string): Promise<void> {
    return this.change(id, async (tx, current) => {
      await this.apply(tx, current, { type: "signature_withheld", at: new Date().toISOString() });
    });
  }

  expire(id: string): Promise<void> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      if (isStoredDeadlineReached(current.signing_deadline, Date.parse(at)))
        await this.stop(tx, current, "deadline_elapsed", at);
    });
  }

  claimCancellation(id: string): Promise<FireblocksSigningProposalRow | null> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      if (!canRequestCustodyProposalCancellation(current.state, at)) return null;
      const row = await this.apply(tx, current, { type: "cancel_requested", at });
      return row.version === current.version ? null : row;
    });
  }

  recordCancellation(
    id: string,
    attempt: number,
    outcome: "cancel_accepted" | "cancel_declined" | "cancel_ambiguous"
  ): Promise<void> {
    return this.change(id, async (tx, current) => {
      if (current.state.cancelAttempt === attempt)
        await this.apply(tx, current, { type: outcome, at: new Date().toISOString() });
    });
  }

  /** A withdrawal records the identity it found, stops the request and claims the cancellation
   * attempt in one CAS, before anything is sent: only the claimant of an attempt cancels it. */
  claimWithdrawal(
    id: string,
    seen: { providerId: string; providerStatus: string } | undefined
  ): Promise<number | null> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      // A create response lost before its status arrives leaves the proposal in
      // submitting although the provider accepted it. Record the pending status
      // the withdrawal found, with its identity, so the withdrawal can claim the
      // cancellation below instead of reconciliation sending the same
      // cancellation again.
      const stopped =
        seen !== undefined && current.state.providerTransactionId === null
          ? await this.apply(tx, current, {
              type: "observed",
              at,
              phase: "pending",
              providerTransactionId: seen.providerId,
              providerStatus: seen.providerStatus,
              providerSubStatus: null,
            })
          : current;
      const row = await this.stop(
        tx,
        stopped,
        isStoredDeadlineReached(stopped.signing_deadline, Date.parse(at))
          ? "deadline_elapsed"
          : "request_ended",
        at
      );
      if (!canRequestCustodyProposalCancellation(row.state, at)) return null;
      const claimed = await this.apply(tx, row, { type: "cancel_requested", at });
      return claimed.version === row.version ? null : claimed.state.cancelAttempt;
    });
  }

  async claimPoll(id: string): Promise<boolean> {
    // Poll claiming changes scheduling only, never the authority worker's clock.
    const now = Date.now();
    return (
      (await this.db.queryOne(
        `UPDATE custody_proposals SET last_polled_at = ?
        WHERE id = ? AND organization_id = ? AND project_id = ? AND kind = 'sign_only'
          AND status = 'active' AND provider_phase IN (${ACTIVE_PHASES_SQL})
          AND (last_polled_at IS NULL OR sdp_try_parse_timestamp(last_polled_at) < ?::timestamptz)
          RETURNING id`,
        [
          new Date(now).toISOString(),
          id,
          this.scope.organizationId,
          this.scope.projectId,
          new Date(now - 15_000).toISOString(),
        ]
      )) !== null
    );
  }
}
