import type { SdpEnvironment } from "@sdp/types/api-keys";
import { EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES } from "@sdp/types/earn";
import { type OperationReference, TERMINAL_OPERATION_STATUSES } from "@sdp/types/operations";
import { notifyChangeWithin } from "@/db/change-notifications";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import type { EarnWalletWithdrawalRequestTransactionRow } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { conflict, internalError, notFound } from "@/lib/errors";

/** Current-request release has no historical redemption or economic payout claim. */
export function isCurrentRedemptionReleaseBuild(
  build: Pick<
    EarnWalletWithdrawalRequestTransactionRow,
    "action" | "mechanism" | "withdrawal_request_id" | "operation_only"
  >
): boolean {
  return (
    build.action === "cancel" &&
    build.mechanism === "operator_redemption" &&
    build.withdrawal_request_id === null &&
    build.operation_only === true
  );
}

/** Exact accepted operation attempt that owns this standalone release build. */
export interface CurrentRedemptionReleaseInput {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  transactionId: string;
  attemptId: string;
}

/** Shared aliases are fixed so every address and reconciliation guard uses one identity. */
const SAME_REDEMPTION_SQL = `
  request.mechanism = 'operator_redemption' AND release.environment = request.environment AND release.request_address = request.request_address
  AND release.organization_id = request.organization_id AND release.project_id = request.project_id
  AND (request.position_id IS NULL OR release.position_id = request.position_id)
  AND release.provider = request.provider
  AND release.owner_address = request.owner_address
  AND release.custody_wallet_id IS NOT DISTINCT FROM request.custody_wallet_id
  AND release.vault_address = request.vault_address
  AND release.token_mint = request.token_mint AND release.share_mint = request.share_mint
  AND release.action = 'cancel' AND release.mechanism = 'operator_redemption'
  AND release.withdrawal_request_id IS NULL AND release.operation_only
  AND release.consumed_attempt_id IS NOT NULL`;
const RELEASE_FOLLOWS_REQUEST_SQL =
  "sdp_try_parse_timestamp(release.consumed_at) >= sdp_try_parse_timestamp(request.created_at)";

export const CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL = `
  ${SAME_REDEMPTION_SQL} AND ${RELEASE_FOLLOWS_REQUEST_SQL}`;

/** Finalized release ends active tracking without inventing a historical payout or cancellation. */
export const FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL = `EXISTS (
  SELECT 1 FROM earn_wallet_withdrawal_request_transactions release
  WHERE ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
    AND release.release_finalized_at IS NOT NULL
)`;

const RELEASE_PROOF_JOIN = `earn_redemption_release_proofs proof
  ON proof.transaction_id = release.id AND proof.organization_id = release.organization_id
    AND proof.status = 'active'`;

/**
 * When a finalized release gave back exactly this request's intermediate, as an instant, else
 * null. A release covers every earlier request at its reused address, but it cancelled only the
 * one the address history proves it closed. SDP never learned how any other ended, so a reader
 * of balances or earnings must not count that one as returned. An unproven release or an
 * unreadable time reads null too, which keeps the request counted as open.
 */
export const CURRENT_REDEMPTION_RELEASED_AT_SQL = `(
  SELECT MAX(sdp_try_parse_timestamp(release.release_finalized_at))
  FROM earn_wallet_withdrawal_request_transactions release
  JOIN ${RELEASE_PROOF_JOIN}
  WHERE ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
    AND release.release_finalized_at IS NOT NULL
    AND proof.creation_signature = request.creation_signature
)`;

/** Scope for freezing a historical request without assigning it a later cycle's outcome. */
export interface CurrentRedemptionRequestFenceInput {
  organizationId: string;
  environment: SdpEnvironment;
  withdrawalRequestId: string;
}

type FencedSourceTable =
  | "earn_vault_withdrawal_requests"
  | "earn_wallet_withdrawal_request_transactions";

async function isSourceFencedByCurrentRedemptionRelease(
  tx: DatabaseExecutor,
  table: FencedSourceTable,
  input: { id: string; organizationId: string; environment: SdpEnvironment }
): Promise<boolean> {
  const row = await tx.queryOne<{ fenced: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM ${table} request
       JOIN earn_wallet_withdrawal_request_transactions release
         ON ${SAME_REDEMPTION_SQL}
         -- An unreadable instant cannot prove a return or safely lift the fence.
         AND ${RELEASE_FOLLOWS_REQUEST_SQL} IS NOT FALSE
       JOIN operation_attempts attempt ON attempt.id = release.consumed_attempt_id
         AND attempt.organization_id = release.organization_id
         AND attempt.project_id = release.project_id AND attempt.environment = release.environment
       JOIN operations operation ON operation.id = attempt.operation_id
         AND operation.organization_id = attempt.organization_id
         AND operation.project_id = attempt.project_id AND operation.environment = attempt.environment
       WHERE request.id = ? AND request.organization_id = ? AND request.environment = ?
         AND (release.release_finalized_at IS NOT NULL
           OR EXISTS (
             SELECT 1 FROM custody_async_transactions execution
             WHERE execution.external_id = attempt.id
               AND execution.organization_id = attempt.organization_id
               AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment
               AND execution.status = 'completed' AND execution.verification_status = 'refused'
           )
           OR operation.status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)}))
     ) AS fenced`,
    [input.id, input.organizationId, input.environment]
  );
  if (row === null) throw internalError("Current redemption release fence result is missing");
  return row.fenced;
}

/** Accepted release may affect a replacement cycle; only definitive no-effect failure lifts it. */
export function isRequestFencedByCurrentRedemptionReleaseWithin(
  tx: DatabaseExecutor,
  input: CurrentRedemptionRequestFenceInput
): Promise<boolean> {
  return isSourceFencedByCurrentRedemptionRelease(tx, "earn_vault_withdrawal_requests", {
    ...input,
    id: input.withdrawalRequestId,
  });
}

/** Retained build identity prevents late history adoption from masquerading as a new request. */
export function isQueuedBuildFencedByCurrentRedemptionReleaseWithin(
  tx: DatabaseExecutor,
  input: { transactionId: string; organizationId: string; environment: SdpEnvironment }
): Promise<boolean> {
  return isSourceFencedByCurrentRedemptionRelease(
    tx,
    "earn_wallet_withdrawal_request_transactions",
    {
      ...input,
      id: input.transactionId,
    }
  );
}

/** A finalized release that ended an open request's tracking. */
export interface SupersedingRedemptionRelease {
  acceptedAt: string;
  finalizedAt: string;
  /**
   * Whether history proves it gave back exactly this request. A release also covers older
   * requests at its reused address, and SDP never learned how those ended.
   */
  cancelsRequest: boolean | null;
  signature: string | null;
}

/** Releasing a provider request changes no historical financial request row. */
export interface CurrentRedemptionReleaseRepository {
  findSupersedingRedemptionRelease(input: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    withdrawalRequestId: string;
  }): Promise<SupersedingRedemptionRelease | null>;
  isRequestFencedByCurrentRedemptionRelease(
    input: CurrentRedemptionRequestFenceInput
  ): Promise<boolean>;
  consumeCurrentRedemptionRelease(
    input: CurrentRedemptionReleaseInput & {
      signedTransaction: string;
      signature: string;
    }
  ): Promise<EarnWalletWithdrawalRequestTransactionRow>;
  recordCurrentRedemptionReleaseFinalized(
    input: CurrentRedemptionReleaseInput & {
      /** The creation history proves this release closed; null when nothing proved it. */
      closedCreationSignature: string | null;
    }
  ): Promise<EarnWalletWithdrawalRequestTransactionRow>;
  /**
   * Finalized releases that never recorded which redemption they closed, claimed for one more
   * proof each. An earlier revision or an operator wrote these.
   */
  claimUnprovenRedemptionReleases(input: {
    environment: SdpEnvironment;
    retryBefore: string;
    limit: number;
  }): Promise<UnprovenRedemptionRelease[]>;
  /** Record, once, the creation a finalized release closed. */
  recordRedemptionReleaseClosedCreation(input: ReleaseProof): Promise<void>;
  /**
   * Mark cancelled each operation stored as superseded whose own redemption a proven release
   * closed. Returns how many changed.
   */
  cancelProvenSupersededOperations(input: { environment: SdpEnvironment }): Promise<number>;
  /** First finalized miss after expiry; only a later miss can prove the release never ran. */
  recordCurrentRedemptionReleaseAbsent(
    input: CurrentRedemptionReleaseInput
  ): Promise<EarnWalletWithdrawalRequestTransactionRow>;
}

/** What a proof of one finalized release needs: the release and the redemption it reviewed. */
export interface UnprovenRedemptionRelease
  extends Pick<
    EarnWalletWithdrawalRequestTransactionRow,
    | "id"
    | "organization_id"
    | "environment"
    | "provider"
    | "vault_address"
    | "request_address"
    | "owner_address"
  > {
  share_decimals: number;
  asset_decimals: number;
  release_amount: string;
  intermediate_mint: string;
  release_creation_signature: string;
  /** The accepted attempt that sent the release, and its transaction signature. */
  attempt_id: string;
  signature: string;
}

type ReleaseProof = Pick<
  CurrentRedemptionReleaseInput,
  "organizationId" | "transactionId" | "environment"
> & {
  closedCreationSignature: string;
};

/** A claim can race a retry. The first proof is permanent. */
async function recordReleaseProof(db: DatabaseExecutor, input: ReleaseProof): Promise<void> {
  await db.execute(
    `INSERT INTO earn_redemption_release_proofs (transaction_id, organization_id, creation_signature)
     SELECT id, organization_id, ? FROM earn_wallet_withdrawal_request_transactions
     WHERE id = ? AND organization_id = ? AND environment = ?
       AND release_finalized_at IS NOT NULL AND mechanism = 'operator_redemption'
       AND action = 'cancel' AND withdrawal_request_id IS NULL AND operation_only
     ON CONFLICT (transaction_id) DO NOTHING`,
    [input.closedCreationSignature, input.transactionId, input.organizationId, input.environment]
  );
}

type Scope = Pick<CurrentRedemptionReleaseInput, "organizationId" | "projectId" | "environment">;
type AttemptReference = { id: string; buildRef: OperationReference | null };
type ReleaseBuild = EarnWalletWithdrawalRequestTransactionRow & {
  signed_transaction: string | null;
  signature: string | null;
  execution_requested_at: string | null;
};
const values = (scope: Scope) => [scope.organizationId, scope.projectId, scope.environment];

/** Lock the scoped build before checking which withdrawal a cancellation can release. */
export async function lockQueuedWithdrawalBuild(
  tx: DatabaseExecutor,
  scope: Scope,
  attempt: AttemptReference
): Promise<EarnWalletWithdrawalRequestTransactionRow | null> {
  if (attempt.buildRef?.kind !== "earn.queued_transaction") return null;
  return tx.queryOne<EarnWalletWithdrawalRequestTransactionRow>(
    `SELECT * FROM earn_wallet_withdrawal_request_transactions
     WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ? FOR UPDATE`,
    [attempt.buildRef.id, ...values(scope)]
  );
}

async function requireAttempt(
  tx: DatabaseExecutor,
  input: CurrentRedemptionReleaseInput
): Promise<ReleaseBuild> {
  const row = await tx.queryOne<ReleaseBuild>(
    `SELECT build.*, attempt.signed_transaction, attempt.signature, attempt.execution_requested_at
     FROM operations operation
     JOIN operation_attempts attempt ON attempt.operation_id = operation.id
       AND attempt.organization_id = operation.organization_id
       AND attempt.project_id = operation.project_id AND attempt.environment = operation.environment
       AND attempt.action_id = operation.action_id AND attempt.action_version = operation.action_version
     JOIN earn_wallet_withdrawal_request_transactions build
       ON build.id = attempt.build_ref ->> 'id'
       AND attempt.build_ref ->> 'kind' = 'earn.queued_transaction'
       AND build.organization_id = operation.organization_id
       AND build.project_id = operation.project_id AND build.environment = operation.environment
     WHERE build.id = ? AND attempt.id = ?
       AND operation.organization_id = ? AND operation.project_id = ? AND operation.environment = ?
       AND operation.kind = 'earn.withdraw' AND operation.action_purpose = 'execute'
       AND operation.intent ->> 'positionId' = build.position_id
       AND operation.intent -> 'amount' ->> 'kind' = 'all'
       AND operation.terms -> 'options' @> '[{"id":"release_current_redemption","mechanism":"release_current_redemption"}]'::jsonb
       -- As preparedWithdrawalOption reads it: the stored route, else the only option.
       AND CASE WHEN operation.terms -> 'selectedOptionId' IS NOT NULL
         THEN operation.terms ->> 'selectedOptionId' = 'release_current_redemption'
         ELSE jsonb_array_length(operation.terms -> 'options') = 1 END
       AND ((build.custody_wallet_id IS NULL AND operation.source ->> 'ownerAddress' = build.owner_address)
         OR (build.custody_wallet_id IS NOT NULL AND operation.source ->> 'walletId' = build.custody_wallet_id))
     FOR UPDATE OF operation, attempt, build`,
    [input.transactionId, input.attemptId, ...values(input)]
  );
  if (row === null || !isCurrentRedemptionReleaseBuild(row))
    throw notFound("Accepted current redemption release");
  return { ...row, last_valid_block_height: String(row.last_valid_block_height) };
}

/** Acquire the global owner/PDA fence in the same transaction as submit acceptance. */
export async function acceptCurrentRedemptionReleaseWithin(
  tx: DatabaseExecutor,
  scope: Scope,
  attempt: AttemptReference,
  build: EarnWalletWithdrawalRequestTransactionRow
): Promise<void> {
  if (!isCurrentRedemptionReleaseBuild(build)) return;
  await requireAttempt(tx, { ...scope, transactionId: build.id, attemptId: attempt.id });
  await tx.queryOne("SELECT pg_advisory_xact_lock(2, hashtext(?))", [
    `${scope.environment}:${build.request_address}`,
  ]);
  const lease = await tx.queryOne(
    `INSERT INTO earn_vault_withdrawal_request_pda_leases
       (environment, request_address, lease_token, occupied, expires_at, last_valid_block_height)
     VALUES (?, ?, ?, TRUE, '9999-12-31T23:59:59.999Z', NULL)
     ON CONFLICT (environment, request_address) DO UPDATE
       SET lease_token = EXCLUDED.lease_token, occupied = TRUE,
           expires_at = EXCLUDED.expires_at, last_valid_block_height = NULL
     WHERE NOT earn_vault_withdrawal_request_pda_leases.custody_held
       AND (earn_vault_withdrawal_request_pda_leases.lease_token = EXCLUDED.lease_token
       OR (NOT earn_vault_withdrawal_request_pda_leases.occupied
         AND earn_vault_withdrawal_request_pda_leases.last_valid_block_height IS NULL)
       OR (earn_vault_withdrawal_request_pda_leases.occupied AND EXISTS (
         SELECT 1 FROM earn_vault_withdrawal_requests request
         WHERE request.id = earn_vault_withdrawal_request_pda_leases.lease_token
           AND request.organization_id = ? AND request.project_id = ? AND request.environment = ?
           AND request.position_id = ? AND request.owner_address = ?
           AND request.custody_wallet_id IS NOT DISTINCT FROM ?
           AND request.provider = ? AND request.vault_address = ?
           AND request.token_mint = ? AND request.share_mint = ?
           AND request.request_address = EXCLUDED.request_address
           AND request.mechanism = 'operator_redemption'
           AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)}))))
     RETURNING lease_token`,
    [
      scope.environment,
      build.request_address,
      build.id,
      ...values(scope),
      build.position_id,
      build.owner_address,
      build.custody_wallet_id ?? null,
      build.provider,
      build.vault_address,
      build.token_mint,
      build.share_mint,
    ]
  );
  if (lease === null) throw conflict("Another accepted request owns this redemption address");
  if (build.consumed_attempt_id != null && build.consumed_attempt_id !== attempt.id)
    throw conflict("Redemption release already belongs to another operation attempt");
  await tx.execute(
    `UPDATE earn_wallet_withdrawal_request_transactions
     SET consumed_attempt_id = ?, consumed_at = COALESCE(consumed_at,
       to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         updated_at = sdp_iso_now()
     WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?`,
    [attempt.id, build.id, ...values(scope)]
  );
}

/** Safe terminal outcomes restore tracked occupancy or retain the normal PDA cooldown. */
export async function releaseCurrentRedemptionReleaseWithin(
  tx: DatabaseExecutor,
  scope: Scope,
  attempt: AttemptReference
): Promise<void> {
  const build = await lockQueuedWithdrawalBuild(tx, scope, attempt);
  if (!build || !isCurrentRedemptionReleaseBuild(build) || build.consumed_attempt_id !== attempt.id)
    return;
  const refused = await tx.queryOne(
    `SELECT 1 FROM custody_async_transactions WHERE external_id = ? AND organization_id = ?
       AND project_id = ? AND environment = ? AND status = 'completed' AND verification_status = 'refused'`,
    [attempt.id, scope.organizationId, scope.projectId, scope.environment]
  );
  // Refusal can still mean the live redemption was released. Keep its address fenced for reconciliation.
  if (refused !== null) return;
  // Definitive failure restores the prior tracked occupancy. A finalized
  // release starts cooldown without assigning an outcome to that older row.
  await tx.execute(
    `UPDATE earn_vault_withdrawal_request_pda_leases lease
     SET lease_token = COALESCE(request.id, lease.lease_token),
       occupied = request.id IS NOT NULL,
       expires_at = CASE WHEN request.id IS NOT NULL THEN '9999-12-31T23:59:59.999Z'
         ELSE sdp_format_timestamp(now() + INTERVAL '5 minutes') END,
       reuse_not_before = CASE WHEN request.id IS NOT NULL THEN lease.reuse_not_before
         ELSE sdp_format_timestamp(now() + INTERVAL '5 minutes') END,
       last_valid_block_height = NULL
     FROM (SELECT (SELECT request.id FROM earn_vault_withdrawal_requests request
       WHERE request.organization_id = ? AND request.project_id = ? AND request.environment = ?
         AND request.position_id = ? AND request.owner_address = ? AND request.custody_wallet_id IS NOT DISTINCT FROM ?
         AND request.provider = ? AND request.vault_address = ? AND request.token_mint = ? AND request.share_mint = ?
         AND request.request_address = ? AND request.mechanism = 'operator_redemption'
         AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
         AND ?::text IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM earn_wallet_withdrawal_request_transactions release
           WHERE ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
             AND release.release_finalized_at IS NOT NULL
         )
       ORDER BY request.created_at DESC, request.id DESC LIMIT 1) AS id) request
     WHERE lease.environment = ? AND lease.request_address = ? AND lease.lease_token = ? AND lease.occupied`,
    [
      ...values(scope),
      build.position_id,
      build.owner_address,
      build.custody_wallet_id ?? null,
      build.provider,
      build.vault_address,
      build.token_mint,
      build.share_mint,
      build.request_address,
      build.release_finalized_at ?? null,
      scope.environment,
      build.request_address,
      build.id,
    ]
  );
}

/** Storage proof is local to one attempt; provider evidence is checked before recording. */
export function createCurrentRedemptionReleaseRepository(
  db: DatabaseClient
): CurrentRedemptionReleaseRepository {
  return {
    async findSupersedingRedemptionRelease(input) {
      const row = await db.queryOne<{
        accepted_at: string;
        finalized_at: string;
        cancels_request: boolean | null;
        signature: string | null;
      }>(
        `SELECT COALESCE(attempt.execution_requested_at, release.consumed_at) AS accepted_at,
           release.release_finalized_at AS finalized_at,
           proof.creation_signature = request.creation_signature AS cancels_request,
           attempt.signature
         FROM earn_vault_withdrawal_requests request
         JOIN earn_wallet_withdrawal_request_transactions release
           ON ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
         JOIN operation_attempts attempt ON attempt.id = release.consumed_attempt_id
           AND attempt.organization_id = release.organization_id
           AND attempt.project_id = release.project_id AND attempt.environment = release.environment
         LEFT JOIN ${RELEASE_PROOF_JOIN}
         WHERE request.id = ? AND request.organization_id = ?
           AND request.project_id = ? AND request.environment = ?
           AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
           AND release.release_finalized_at IS NOT NULL
         -- Its own cancellation first, so a later release of another request never replaces it.
         ORDER BY cancels_request DESC NULLS LAST,
           sdp_try_parse_timestamp(release.release_finalized_at) DESC NULLS LAST,
           release.id DESC LIMIT 1`,
        [input.withdrawalRequestId, ...values(input)]
      );
      return row === null
        ? null
        : {
            acceptedAt: row.accepted_at,
            finalizedAt: row.finalized_at,
            cancelsRequest: row.cancels_request,
            signature: row.signature,
          };
    },
    isRequestFencedByCurrentRedemptionRelease(input) {
      return isRequestFencedByCurrentRedemptionReleaseWithin(db, input);
    },
    async consumeCurrentRedemptionRelease(input) {
      return db.transaction(async (tx) => {
        const build = await requireAttempt(tx, input);
        if (
          build.consumed_attempt_id !== input.attemptId ||
          build.execution_requested_at === null ||
          build.signed_transaction !== input.signedTransaction ||
          build.signature !== input.signature
        )
          throw conflict("Redemption release does not match its accepted signed attempt");
        const lease = await tx.queryOne(
          `SELECT lease_token FROM earn_vault_withdrawal_request_pda_leases
           WHERE environment = ? AND request_address = ? AND lease_token = ? AND occupied`,
          [input.environment, build.request_address, build.id]
        );
        if (lease === null && build.release_finalized_at == null)
          throw conflict("Accepted redemption release lost its address fence");
        return build;
      });
    },
    async recordCurrentRedemptionReleaseFinalized(input) {
      return db.transaction(async (tx) => {
        const build = await requireAttempt(tx, input);
        if (
          build.consumed_attempt_id !== input.attemptId ||
          build.execution_requested_at === null ||
          build.signed_transaction === null ||
          build.signature === null
        )
          throw conflict("Redemption release has no accepted signed attempt");
        const updated = await tx.queryOne<EarnWalletWithdrawalRequestTransactionRow>(
          `UPDATE earn_wallet_withdrawal_request_transactions
           SET release_finalized_at = COALESCE(release_finalized_at, sdp_iso_now()),
             updated_at = sdp_iso_now()
           WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ? RETURNING *`,
          [input.transactionId, ...values(input)]
        );
        if (updated === null) throw notFound("Current redemption release");
        if (input.closedCreationSignature !== null)
          await recordReleaseProof(tx, {
            ...input,
            closedCreationSignature: input.closedCreationSignature,
          });
        if (build.release_finalized_at == null) {
          // The release refills the holding, as a cancelled request does. Reopening and bumping
          // the position makes a close decided on the empty balance before it fail its check.
          await tx.execute(
            `UPDATE earn_positions SET closed_at = NULL, updated_at = sdp_iso_now()
             WHERE id = ? AND organization_id = ?`,
            [build.position_id, input.organizationId]
          );
        }
        return { ...updated, last_valid_block_height: String(updated.last_valid_block_height) };
      });
    },
    async claimUnprovenRedemptionReleases(input) {
      const rows = await db.queryMany<UnprovenRedemptionRelease>(
        `WITH candidates AS MATERIALIZED (
           SELECT id FROM earn_wallet_withdrawal_request_transactions release
           WHERE environment = ? AND action = 'cancel' AND mechanism = 'operator_redemption'
             AND withdrawal_request_id IS NULL AND operation_only
             AND consumed_attempt_id IS NOT NULL
             AND release_finalized_at IS NOT NULL
             -- An archived proof still reserves its transaction. Never recreate it.
             AND NOT EXISTS (SELECT 1 FROM earn_redemption_release_proofs proof
               WHERE proof.transaction_id = release.id AND proof.organization_id = release.organization_id)
             AND release_creation_signature IS NOT NULL AND release_amount IS NOT NULL
             AND intermediate_mint IS NOT NULL
             AND share_decimals IS NOT NULL AND asset_decimals IS NOT NULL
             AND sdp_try_parse_timestamp(updated_at) <= ?::timestamptz
           ORDER BY sdp_try_parse_timestamp(updated_at), id
           LIMIT ?
           FOR UPDATE SKIP LOCKED
         ), claimed AS (
           UPDATE earn_wallet_withdrawal_request_transactions build
           SET updated_at = sdp_iso_now()
           FROM candidates
           WHERE build.id = candidates.id
           RETURNING build.*
         )
         SELECT claimed.id, claimed.organization_id, claimed.environment, claimed.provider,
           claimed.vault_address, claimed.request_address, claimed.owner_address,
           claimed.share_decimals, claimed.asset_decimals, claimed.release_amount, claimed.intermediate_mint,
           claimed.release_creation_signature, attempt.id AS attempt_id, attempt.signature
         FROM claimed
         JOIN operation_attempts attempt ON attempt.id = claimed.consumed_attempt_id
           AND attempt.organization_id = claimed.organization_id
           AND attempt.project_id = claimed.project_id AND attempt.environment = claimed.environment
         WHERE attempt.signature IS NOT NULL`,
        [input.environment, input.retryBefore, input.limit]
      );
      return rows.map((row) => ({
        ...row,
        share_decimals: Number(row.share_decimals),
        asset_decimals: Number(row.asset_decimals),
      }));
    },
    async recordRedemptionReleaseClosedCreation(input) {
      await recordReleaseProof(db, input);
    },
    async cancelProvenSupersededOperations(input) {
      return db.transaction(async (tx) => {
        // Only a stored superseded outcome moves, and only for the request history names.
        const cancelled = await tx.queryMany<{ id: string; project_id: string }>(
          `UPDATE operations operation
           SET status = 'cancelled', error = NULL, updated_at = sdp_iso_now()
           FROM earn_wallet_withdrawal_request_transactions release
           JOIN ${RELEASE_PROOF_JOIN}
           JOIN earn_vault_withdrawal_requests request
             ON ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
             AND proof.creation_signature = request.creation_signature
           WHERE release.environment = ? AND release.release_finalized_at IS NOT NULL
             AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
             AND operation.kind = 'earn.withdraw'
             AND operation.organization_id = request.organization_id
             AND operation.project_id = request.project_id
             AND operation.environment = request.environment
             AND operation.resource_ref ->> 'kind' = 'earn.withdrawal_request'
             AND operation.resource_ref ->> 'id' = request.id
             AND operation.status = 'failed'
             AND operation.error ->> 'code' = 'REDEMPTION_SUPERSEDED'
           RETURNING operation.id, operation.project_id`,
          [input.environment]
        );
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- hints share the writer's transaction.
        for (const operation of cancelled)
          await notifyChangeWithin(tx, {
            environment: input.environment,
            projectId: operation.project_id,
            kind: "operation",
            id: operation.id,
          });
        return cancelled.length;
      });
    },
    async recordCurrentRedemptionReleaseAbsent(input) {
      return db.transaction(async (tx) => {
        const build = await requireAttempt(tx, input);
        if (
          build.consumed_attempt_id !== input.attemptId ||
          build.execution_requested_at === null ||
          build.signed_transaction === null ||
          build.signature === null
        )
          throw conflict("Redemption release has no accepted signed attempt");
        // Keep the first miss: only a later miss may complete the absence proof.
        const updated = await tx.queryOne<EarnWalletWithdrawalRequestTransactionRow>(
          `UPDATE earn_wallet_withdrawal_request_transactions
           SET release_absence_observed_at = COALESCE(release_absence_observed_at, sdp_iso_now()),
             updated_at = sdp_iso_now()
           WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
             AND release_finalized_at IS NULL RETURNING *`,
          [input.transactionId, ...values(input)]
        );
        if (updated === null) throw conflict("Redemption release already finalized");
        return { ...updated, last_valid_block_height: String(updated.last_valid_block_height) };
      });
    },
  };
}
