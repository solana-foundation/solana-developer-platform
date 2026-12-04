import {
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
      return row.id;
    });
  }

  private async load(
    tx: DatabaseExecutor,
    id: string
  ): Promise<FireblocksSigningProposalRow | null> {
    const raw = await tx.queryOne(
      `SELECT * FROM custody_proposals WHERE id = ? AND organization_id = ? AND project_id = ?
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
      const { result } = await work(tx, current);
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
    const rows = await this.db.queryMany<Record<string, unknown>>(
      `SELECT * FROM custody_proposals WHERE organization_id = ? AND project_id = ?
        AND custody_wallet_id = ? AND kind = 'sign_only' AND status = 'active'
       ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`,
      [this.scope.organizationId, this.scope.projectId, walletId, offset]
    );
    return rows.map(signingRow);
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

  withholdSignature(id: string): Promise<void> {
    return this.change(id, async (tx, current) => ({
      row: await this.apply(tx, current, {
        type: "signature_withheld",
        at: new Date().toISOString(),
      }),
      result: undefined,
    }));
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

  /** A withdrawal records the identity it found, stops the request and claims the cancellation
   * attempt in one CAS, before anything is sent: only the claimant of an attempt cancels it. */
  claimWithdrawal(id: string, providerTransactionId: string | undefined): Promise<number | null> {
    return this.change(id, async (tx, current) => {
      const at = new Date().toISOString();
      // A create response lost before its status arrives leaves the proposal in
      // submitting although the provider accepted it. Record the status the
      // create would have reported, with the identity the withdrawal found by
      // external id, so the withdrawal can claim the cancellation below instead
      // of reconciliation sending the same cancellation again.
      const stopped =
        providerTransactionId !== undefined && current.state.providerTransactionId === null
          ? await this.apply(tx, current, {
              type: "observed",
              at,
              phase: fireblocksSigningPhase("SUBMITTED"),
              providerTransactionId,
              providerStatus: "SUBMITTED",
              providerSubStatus: null,
            })
          : current;
      const row = await this.stop(
        tx,
        stopped,
        Date.parse(at) >= Date.parse(stopped.signing_deadline)
          ? "deadline_elapsed"
          : "request_ended",
        at
      );
      if (!canRequestCustodyProposalCancellation(row.state, at)) return { row, result: null };
      const claimed = await this.apply(tx, row, { type: "cancel_requested", at });
      return {
        row: claimed,
        result: claimed.version === row.version ? null : claimed.state.cancelAttempt,
      };
    });
  }

  async claimPoll(id: string): Promise<boolean> {
    // Poll claiming changes scheduling only, never the authority worker's clock.
    return (
      (await this.db.queryOne(
        `UPDATE custody_proposals SET last_polled_at = ?
        WHERE id = ? AND organization_id = ? AND project_id = ? AND kind = 'sign_only'
          AND status = 'active' AND provider_phase IN (${ACTIVE_PHASES_SQL})
          AND (last_polled_at IS NULL OR last_polled_at < ?) RETURNING id`,
        [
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
