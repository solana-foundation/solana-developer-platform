import type { SdpEnvironment } from "@sdp/types/api-keys";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { buildInClause } from "@/db/postgres-utils";
import { DEPOSIT_SYNC_WANTED_CHANNEL } from "@/db/wallet-watch-notifications";

/**
 * Where one address's deposit scan stands (ADR 0015). `until` is the newest signature read
 * through: everything at or before it is recorded. An unfinished interval holds the newest
 * signature it started from (`upper`) and the oldest it has read so far (`before`); `until`
 * moves to `upper` only once the interval is read down to `until`. `first` marks the address's
 * first interval, which stops after `firstSyncSignatures`; `read` counts what it has read so
 * far, across resumes. Once an address has a state it is read in full, even when its first
 * interval found nothing.
 */
export const addressScanSchema = z.object({
  until: z.string().nullable(),
  upper: z.string().nullable(),
  before: z.string().nullable(),
  first: z.boolean().default(false),
  read: z.number().int().nonnegative().default(0),
});
export type AddressScan = z.infer<typeof addressScanSchema>;

export const walletScanSchema = z.record(z.string(), addressScanSchema);
export type WalletScan = z.infer<typeof walletScanSchema>;

/** A wallet a worker holds, with the address and wallet ids its custody wallet has now. */
export interface ClaimedWalletSync {
  custodyWalletId: string;
  walletId: string;
  organizationId: string;
  projectId: string;
  address: string;
  /** Empty when the wallet's address changed since the last scan. */
  scan: WalletScan;
  leaseToken: string;
  failures: number;
}

/** One deposit to record: an inbound movement into a custody wallet, by instruction. */
export interface ObservedDepositInput {
  id: string;
  signature: string;
  instructionIndex: number;
  innerInstructionIndex: number | null;
  sourceAddress: string;
  destinationAddress: string;
  token: string;
  amount: string;
  slot: number | null;
  /** The network fee the wallet paid, in lamports: 0 when the sender paid it. */
  fee: number | null;
  /** The block time, as the row's `created_at` and `block_time`. */
  occurredAt: string;
}

/** How fresh a project's recorded deposits are, for the readers that asked for them. */
export interface DepositSyncState {
  status: "current" | "updating";
  /** The oldest last sync among the project's wallets, or null when one has never synced. */
  syncedAt: string | null;
}

const claimedRowSchema = z.object({
  custody_wallet_id: z.string(),
  wallet_id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  public_key: z.string(),
  address: z.string(),
  scan: z.unknown(),
  lease_token: z.string(),
  failures: z.coerce.number(),
});

function toClaimed(row: unknown): ClaimedWalletSync {
  const parsed = claimedRowSchema.parse(row);
  const scan = walletScanSchema.safeParse(parsed.scan);
  return {
    custodyWalletId: parsed.custody_wallet_id,
    walletId: parsed.wallet_id,
    organizationId: parsed.organization_id,
    projectId: parsed.project_id,
    address: parsed.public_key,
    // A wallet whose address changed starts over: the old address's coverage is not its own.
    scan: parsed.address === parsed.public_key && scan.success ? scan.data : {},
    leaseToken: parsed.lease_token,
    failures: parsed.failures,
  };
}

/** The active custody wallets of a project in an environment, as sync rows would name them. */
const PROJECT_WALLETS_SQL = `SELECT cw.id AS custody_wallet_id, cw.organization_id, cw.project_id,
       p.environment, cw.public_key
  FROM custody_wallets cw
  JOIN projects p ON p.id = cw.project_id AND p.organization_id = cw.organization_id
 WHERE cw.organization_id = ? AND cw.project_id = ? AND cw.status = 'active'
   AND cw.public_key IS NOT NULL AND LENGTH(cw.public_key) BETWEEN 32 AND 44`;

/** Columns a claim returns: the sync row with its custody wallet's current address and wallet. */
const CLAIM_RETURNING = `s.custody_wallet_id, cw.wallet_id, s.organization_id, s.project_id,
       cw.public_key, s.address, s.scan, s.lease_token, s.failures`;

export interface WalletDepositSyncsRepository {
  /**
   * Ask for fresh deposits on a project's wallets: each gets a sync row, wanted now. Reads no
   * chain and returns how fresh the recorded deposits are.
   */
  markWanted(params: {
    organizationId: string;
    projectId: string;
    custodyWalletId?: string;
    staleBeforeMs: number;
    /** A wallet synced within this long reads as current. */
    currentWithinMs: number;
    maxWallets: number;
  }): Promise<DepositSyncState>;
  /** Claim wanted wallets that are due, oldest sync first, each under a new lease. */
  claimDue(params: {
    environment: SdpEnvironment;
    wantedSinceMs: number;
    staleBeforeMs: number;
    leaseMs: number;
    limit: number;
  }): Promise<ClaimedWalletSync[]>;
  /** Claim one wallet a chain change woke, creating its sync row; null when another holds it. */
  claimWallet(params: {
    environment: SdpEnvironment;
    custodyWalletId: string;
    leaseMs: number;
    /** Claim only when the wallet is due: synced longer ago than this, or mid-interval. */
    dueBeforeMs?: number;
  }): Promise<ClaimedWalletSync | null>;
  /**
   * Record a page of deposits and the scan position after it in one transaction, only while the
   * lease is still this worker's. Movements whose transaction an SDP operation in the project
   * already owns are left out. Returns false when the lease was lost.
   */
  commitPage(params: {
    claim: ClaimedWalletSync;
    deposits: readonly ObservedDepositInput[];
    scan: WalletScan;
  }): Promise<boolean>;
  /** Release the lease: a finished sync records its time, a failed one backs off. */
  release(params: {
    claim: ClaimedWalletSync;
    outcome: { kind: "synced" } | { kind: "partial" } | { kind: "failed"; error: string };
  }): Promise<void>;
  /**
   * Delete this wallet's recorded deposits whose transaction an SDP operation recorded since,
   * so the operation is the one row for it. Returns how many were deleted.
   */
  deleteClaimedDeposits(claim: ClaimedWalletSync): Promise<number>;
}

/**
 * The signatures, among `signatures`, of an SDP operation recorded in the project: any ledger
 * row but a recorded deposit. One indexed probe per source table through the ledger view.
 */
const OWNED_SIGNATURES_SQL = (count: number) => `SELECT DISTINCT u.signature
  FROM unified_transactions u
 WHERE u.organization_id = ? AND u.project_id = ?
   AND u.signature IN (${buildInClause(count)})
   AND NOT (u.module = 'payments' AND EXISTS (
         SELECT 1 FROM payment_transfers own
          WHERE own.id = u.module_id AND own.observed_at IS NOT NULL))`;

/**
 * Of mints that are not well known, the ones the project already deals in: a token its
 * organization issued through SDP, or one a payment, payout or payment request of the project
 * names. A deposit in any other token is not recorded: anyone can send a wallet a token, and
 * SDP lists its own activity, not everything that reached an address.
 */
const PROJECT_MINTS_SQL = (count: number) => `SELECT m.mint FROM (VALUES ${Array.from(
  { length: count },
  () => "(?)"
).join(", ")}) AS m(mint)
 WHERE EXISTS (SELECT 1 FROM issued_tokens it WHERE it.organization_id = ? AND it.mint_address = m.mint)
    OR EXISTS (SELECT 1 FROM payment_transfers pt
                WHERE pt.organization_id = ? AND pt.project_id = ? AND pt.token = m.mint
                  AND pt.observed_at IS NULL)
    OR EXISTS (SELECT 1 FROM payment_requests pr
                WHERE pr.organization_id = ? AND pr.project_id = ? AND pr.token = m.mint)`;

/**
 * The deposit mints worth recording: SOL and the well-known tokens, whose mint addresses
 * nobody else can take, and the project's own (`PROJECT_MINTS_SQL`).
 */
async function recordableMints(
  tx: DatabaseExecutor,
  claim: ClaimedWalletSync,
  deposits: readonly ObservedDepositInput[]
): Promise<Set<string>> {
  const mints = [...new Set(deposits.map((deposit) => deposit.token))];
  const recordable = new Set(mints.filter((mint) => WELL_KNOWN_TOKEN_BY_MINT.has(mint)));
  const unlisted = mints.filter((mint) => !recordable.has(mint));
  if (unlisted.length === 0) return recordable;
  const rows = await tx.queryMany<{ mint: string }>(PROJECT_MINTS_SQL(unlisted.length), [
    ...unlisted,
    claim.organizationId,
    claim.organizationId,
    claim.projectId,
    claim.organizationId,
    claim.projectId,
  ]);
  for (const row of rows) recordable.add(row.mint);
  return recordable;
}

/** Longest a failing wallet waits before its next try. */
const MAX_BACKOFF_SECONDS = 15 * 60;

export function createPostgresWalletDepositSyncsRepository(
  db: DatabaseClient
): WalletDepositSyncsRepository {
  return {
    async markWanted(params) {
      const walletFilter = params.custodyWalletId === undefined ? "" : "AND cw.id = ?";
      const values: unknown[] = [params.organizationId, params.projectId];
      if (params.custodyWalletId !== undefined) values.push(params.custodyWalletId);
      // The wallets least recently synced first, so a project with more wallets than one read
      // marks has every wallet marked in turn. A wallet that is due is named on the worker
      // channel in the same statement, so its sync starts within seconds, not at the next tick.
      const row = await db.queryOne<{ pending: boolean; synced_at: string | null }>(
        `WITH wallets AS (
           ${PROJECT_WALLETS_SQL} ${walletFilter}
            ORDER BY (SELECT s.synced_at FROM wallet_deposit_syncs s WHERE s.custody_wallet_id = cw.id)
                     NULLS FIRST, cw.id
            LIMIT ?
         ),
         wanted AS (
           INSERT INTO wallet_deposit_syncs
             (custody_wallet_id, organization_id, project_id, environment, address, wanted_at)
           SELECT custody_wallet_id, organization_id, project_id, environment, public_key, now()
             FROM wallets
           ON CONFLICT (custody_wallet_id) DO UPDATE SET wanted_at = now()
           RETURNING custody_wallet_id, address, synced_at, scan
         ),
         judged AS (
           SELECT w.custody_wallet_id, w.synced_at, wallets.environment,
                  (w.synced_at IS NULL
                   OR w.address IS DISTINCT FROM wallets.public_key
                   OR EXISTS (SELECT 1 FROM jsonb_each(w.scan) e WHERE e.value->>'upper' IS NOT NULL)
                  ) AS unfinished,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS due,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS stale
             FROM wanted w JOIN wallets USING (custody_wallet_id)
         ),
         woken AS (
           SELECT pg_notify(?, json_build_object(
                    'environment', min(environment),
                    'walletIds', json_agg(custody_wallet_id)
                  )::text)
             FROM judged WHERE due OR unfinished
           HAVING count(*) > 0
         )
         SELECT COALESCE(bool_or(unfinished OR stale), false) AS pending,
                to_char(CASE WHEN bool_and(synced_at IS NOT NULL) THEN min(synced_at) END
                  AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS synced_at,
                (SELECT count(*) FROM woken) AS woken
           FROM judged`,
        [
          ...values,
          params.maxWallets,
          params.staleBeforeMs,
          params.currentWithinMs,
          DEPOSIT_SYNC_WANTED_CHANNEL,
        ]
      );
      return {
        status: row?.pending ? "updating" : "current",
        syncedAt: row?.synced_at ?? null,
      };
    },

    async claimDue(params) {
      const rows = await db.queryMany(
        `WITH due AS (
           SELECT s.custody_wallet_id FROM wallet_deposit_syncs s
            WHERE s.environment = ?
              AND s.wanted_at IS NOT NULL
              AND s.wanted_at > now() - make_interval(secs => ?::double precision / 1000)
              AND (s.synced_at IS NULL
                   OR s.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                   OR EXISTS (SELECT 1 FROM jsonb_each(s.scan) e WHERE e.value->>'upper' IS NOT NULL))
              AND (s.retry_at IS NULL OR s.retry_at <= now())
              AND (s.lease_until IS NULL OR s.lease_until < now())
            ORDER BY s.synced_at NULLS FIRST, s.custody_wallet_id
            LIMIT ?
            FOR UPDATE SKIP LOCKED
         ),
         claimed AS (
           UPDATE wallet_deposit_syncs s
              SET lease_token = gen_random_uuid()::text,
                  lease_until = now() + make_interval(secs => ?::double precision / 1000),
                  updated_at = now()
             FROM due WHERE s.custody_wallet_id = due.custody_wallet_id
           RETURNING s.*
         )
         SELECT ${CLAIM_RETURNING}
           FROM claimed s
           JOIN custody_wallets cw ON cw.id = s.custody_wallet_id AND cw.status = 'active'`,
        [
          params.environment,
          params.wantedSinceMs,
          params.staleBeforeMs,
          params.limit,
          params.leaseMs,
        ]
      );
      return rows.map(toClaimed);
    },

    async claimWallet(params) {
      const row = await db.queryOne(
        `WITH wallet AS (
           SELECT cw.id AS custody_wallet_id, cw.organization_id, cw.project_id, p.environment,
                  cw.public_key
             FROM custody_wallets cw
             JOIN projects p ON p.id = cw.project_id AND p.organization_id = cw.organization_id
            WHERE cw.id = ? AND p.environment = ? AND cw.status = 'active'
              AND LENGTH(cw.public_key) BETWEEN 32 AND 44
         ),
         upserted AS (
           INSERT INTO wallet_deposit_syncs
             (custody_wallet_id, organization_id, project_id, environment, address,
              lease_token, lease_until)
           SELECT custody_wallet_id, organization_id, project_id, environment, public_key,
                  gen_random_uuid()::text,
                  now() + make_interval(secs => ?::double precision / 1000)
             FROM wallet
           ON CONFLICT (custody_wallet_id) DO UPDATE
              SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until,
                  updated_at = now()
            WHERE (wallet_deposit_syncs.lease_until IS NULL
                   OR wallet_deposit_syncs.lease_until < now())
              AND (?::double precision IS NULL
                   OR wallet_deposit_syncs.synced_at IS NULL
                   OR wallet_deposit_syncs.synced_at
                        < now() - make_interval(secs => ?::double precision / 1000)
                   OR EXISTS (SELECT 1 FROM jsonb_each(wallet_deposit_syncs.scan) e
                               WHERE e.value->>'upper' IS NOT NULL))
           RETURNING *
         )
         SELECT ${CLAIM_RETURNING}
           FROM upserted s JOIN custody_wallets cw ON cw.id = s.custody_wallet_id`,
        [
          params.custodyWalletId,
          params.environment,
          params.leaseMs,
          params.dueBeforeMs ?? null,
          params.dueBeforeMs ?? null,
        ]
      );
      return row === null ? null : toClaimed(row);
    },

    async commitPage({ claim, deposits, scan }) {
      return db.transaction(async (tx) => {
        const held = await tx.queryOne(
          `SELECT 1 AS held FROM wallet_deposit_syncs
            WHERE custody_wallet_id = ? AND lease_token = ? AND lease_until > now()
            FOR UPDATE`,
          [claim.custodyWalletId, claim.leaseToken]
        );
        if (held === null) return false;
        await insertDeposits(tx, claim, deposits);
        await tx.execute(
          `UPDATE wallet_deposit_syncs
              SET scan = ?::jsonb, address = ?, updated_at = now()
            WHERE custody_wallet_id = ? AND lease_token = ?`,
          [JSON.stringify(scan), claim.address, claim.custodyWalletId, claim.leaseToken]
        );
        return true;
      });
    },

    async release({ claim, outcome }) {
      if (outcome.kind === "failed") {
        await db.execute(
          `UPDATE wallet_deposit_syncs
              SET lease_token = NULL, lease_until = NULL, failures = failures + 1,
                  retry_at = now() + make_interval(secs => LEAST(?::integer, 15 * power(2, LEAST(failures, 10))::integer)),
                  last_error = LEFT(?, 500), updated_at = now()
            WHERE custody_wallet_id = ? AND lease_token = ?`,
          [MAX_BACKOFF_SECONDS, outcome.error, claim.custodyWalletId, claim.leaseToken]
        );
        return;
      }
      await db.execute(
        `UPDATE wallet_deposit_syncs
            SET lease_token = NULL, lease_until = NULL, failures = 0, retry_at = NULL,
                last_error = NULL,
                synced_at = CASE WHEN ?::boolean THEN now() ELSE synced_at END,
                updated_at = now()
          WHERE custody_wallet_id = ? AND lease_token = ?`,
        [outcome.kind === "synced", claim.custodyWalletId, claim.leaseToken]
      );
    },

    async deleteClaimedDeposits(claim) {
      // Bounded to a week of recorded deposits: an operation records its signature within
      // minutes of the chain, so an older deposit is not waiting for one.
      return db.execute(
        `DELETE FROM payment_transfers pt
          WHERE pt.organization_id = ? AND pt.project_id = ? AND pt.custody_wallet_id = ?
            AND pt.observed_at IS NOT NULL
            AND pt.observed_at > now() - interval '7 days'
            AND NOT EXISTS (SELECT 1 FROM payment_requests pr WHERE pr.fulfilled_by_transfer_id = pt.id)
            AND EXISTS (
              SELECT 1 FROM unified_transactions u
               WHERE u.organization_id = pt.organization_id AND u.project_id = pt.project_id
                 AND u.signature = pt.signature AND u.module_id <> pt.id
                 AND NOT (u.module = 'payments' AND EXISTS (
                       SELECT 1 FROM payment_transfers own
                        WHERE own.id = u.module_id AND own.observed_at IS NOT NULL)))`,
        [claim.organizationId, claim.projectId, claim.custodyWalletId]
      );
    },
  };
}

async function insertDeposits(
  tx: DatabaseExecutor,
  claim: ClaimedWalletSync,
  deposits: readonly ObservedDepositInput[]
): Promise<void> {
  if (deposits.length === 0) return;
  const signatures = [...new Set(deposits.map((deposit) => deposit.signature))];
  const owned = await tx.queryMany<{ signature: string }>(OWNED_SIGNATURES_SQL(signatures.length), [
    claim.organizationId,
    claim.projectId,
    ...signatures,
  ]);
  const ownedSignatures = new Set(owned.map((row) => row.signature));
  const mints = await recordableMints(tx, claim, deposits);
  for (const deposit of deposits) {
    if (ownedSignatures.has(deposit.signature) || !mints.has(deposit.token)) continue;
    // A movement already recorded is skipped by its identity index (0300), so a replay adds
    // nothing and two identical transfers in one transaction keep a row each.
    // The contact is the one counterparty in the project with the sender's address; none when
    // the address is unknown or two counterparties share it. A later contact edit leaves it.
    await tx.execute(
      `INSERT INTO payment_transfers (
         id, organization_id, project_id, custody_wallet_id, wallet_id, counterparty_id,
         source_address, destination_address, token, amount, type, direction, status,
         ramps_memo, provider_data, signature, slot, block_time, fee,
         observed_at, instruction_index, inner_instruction_index, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?,
         (SELECT CASE WHEN COUNT(DISTINCT a.counterparty_id) = 1 THEN MIN(a.counterparty_id) END
            FROM counterparty_accounts a
            JOIN counterparties c ON c.id = a.counterparty_id
             AND c.organization_id = a.organization_id AND c.project_id = a.project_id
           WHERE a.organization_id = ? AND a.project_id = ? AND a.status = 'active'
             AND c.status = 'active' AND a.account_kind = 'crypto_wallet'
             AND COALESCE(a.address, a.details->>'address') = ?),
         ?, ?, ?, ?, 'transfer', 'inbound', 'finalized',
         '{}'::jsonb, '{}'::jsonb, ?, ?, ?, ?,
         now(), ?, ?, ?, sdp_iso_now()
       )
       ON CONFLICT (custody_wallet_id, signature, instruction_index, (COALESCE(inner_instruction_index, -1)))
         WHERE observed_at IS NOT NULL
       DO NOTHING`,
      [
        deposit.id,
        claim.organizationId,
        claim.projectId,
        claim.custodyWalletId,
        claim.walletId,
        claim.organizationId,
        claim.projectId,
        deposit.sourceAddress,
        deposit.sourceAddress,
        deposit.destinationAddress,
        deposit.token,
        deposit.amount,
        deposit.signature,
        deposit.slot,
        deposit.occurredAt,
        deposit.fee,
        deposit.instructionIndex,
        deposit.innerInstructionIndex,
        deposit.occurredAt,
      ]
    );
  }
}
