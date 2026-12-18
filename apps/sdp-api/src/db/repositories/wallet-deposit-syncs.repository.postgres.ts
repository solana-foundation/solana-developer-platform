import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { assertNever } from "@sdp/types/payments";
import {
  DEPOSIT_SCAN_ACCOUNT_STATUSES,
  type DepositSyncStatus,
  WALLET_DEPOSIT_SYNC_STATUSES,
  WALLET_DEPOSIT_SYNC_TRANSITIONS,
  WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES,
  type WalletDepositSyncStatus,
} from "@sdp/types/unified-transactions";
import { CLUSTER_BY_SDP_ENVIRONMENT, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { buildInClause } from "@/db/postgres-utils";
import { DEPOSIT_SYNC_WANTED_CHANNEL } from "@/db/wallet-watch-notifications";
import { TWIN_CUSTODY_WALLETS_SQL } from "./custody-wallet-twins";
import { type ObservedMovementRecord, observedMovementsInsert } from "./observed-movement-insert";

/**
 * Where one address's deposit scan stands (ADR 0015). `until` is the newest signature read
 * through: everything at or before it is recorded. A `reading` address holds the newest
 * signature its interval started from (`upper`) and the oldest it has read so far (`before`);
 * once the interval is read down to `until` it is `current`, at `until` = `upper`. `first` marks the address's
 * first interval, which stops after `firstSyncSignatures`; `read` counts what it has read so
 * far, across resumes; it stops at that count only once it also reaches back a day, so a first
 * read covers every deposit of the viewer's day. `checkedAt` is when an interval of the address
 * last finished: a wallet with more token accounts than one sync reads takes the least recently
 * checked first. Once an address has a state it is read in full, even when its first interval
 * found nothing. `account` says whether a token account is among the owner's open accounts;
 * a `closed` one keeps `closedAt`, when it was first missed, and is read until a read finishes
 * `closedSettleMs` after that, then dropped. A state written before these fields reads `open`.
 */
/**
 * A token account found and saved before any of its history is read, so it stays in the scan if
 * it closes first. `first` says whether its first interval takes the first sync's cap.
 */
export const foundAddressScanSchema = z.object({
  stage: z.literal("found"),
  first: z.boolean(),
  account: z.enum(DEPOSIT_SCAN_ACCOUNT_STATUSES).default("open"),
  closedAt: z.string().nullable().default(null),
  /**
   * Whether what this state has read through recorded sends too (ADR 0015). Only a revision that
   * records sends writes it, and an older one drops it on its next write, so an address it read
   * past is read again below its checkpoint.
   */
  sends: z.boolean().default(false),
});
export type FoundAddressScan = z.infer<typeof foundAddressScanSchema>;

/** An address with an interval part read, or its first interval not yet started. */
export const readingAddressScanSchema = z.object({
  stage: z.literal("reading"),
  until: z.string().nullable(),
  upper: z.string().nullable(),
  before: z.string().nullable(),
  first: z.boolean(),
  read: z.number().int().nonnegative(),
  checkedAt: z.string().nullable(),
  /**
   * A signature the interval reads past before the first sync's cap can end it: the checkpoint
   * of a scan backfilled for sends (`withSendsBackfill`), so the unread history above it is read
   * whole and the checkpoint itself again. Null once passed, and for any other interval.
   */
  floor: z.string().nullable().default(null),
  account: z.enum(DEPOSIT_SCAN_ACCOUNT_STATUSES).default("open"),
  closedAt: z.string().nullable().default(null),
  /**
   * Whether what this state has read through recorded sends too (ADR 0015). Only a revision that
   * records sends writes it, and an older one drops it on its next write, so an address it read
   * past is read again below its checkpoint.
   */
  sends: z.boolean().default(false),
});
export type ReadingAddressScan = z.infer<typeof readingAddressScanSchema>;

/** An address read through to `until`: its next interval starts from the newest signature. */
export const currentAddressScanSchema = z.object({
  stage: z.literal("current"),
  until: z.string().nullable(),
  checkedAt: z.string(),
  account: z.enum(DEPOSIT_SCAN_ACCOUNT_STATUSES).default("open"),
  closedAt: z.string().nullable().default(null),
  /**
   * Whether what this state has read through recorded sends too (ADR 0015). Only a revision that
   * records sends writes it, and an older one drops it on its next write, so an address it read
   * past is read again below its checkpoint.
   */
  sends: z.boolean().default(false),
});

export const addressScanSchema = z.discriminatedUnion("stage", [
  foundAddressScanSchema,
  readingAddressScanSchema,
  currentAddressScanSchema,
]);
export type AddressScan = z.infer<typeof addressScanSchema>;

export const walletScanSchema = z.record(z.string(), addressScanSchema);
export type WalletScan = z.infer<typeof walletScanSchema>;

/**
 * An address a worker holds, with the custody wallet that reads it now: the lowest id among the
 * project's active custody wallets at the address, under which its deposits are recorded.
 */
export interface ClaimedWalletSync {
  custodyWalletId: string;
  walletId: string;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  address: string;
  scan: WalletScan;
  /** `unread` until the address's first full read finishes. */
  status: WalletDepositSyncStatus;
  leaseToken: string;
  failures: number;
  /** When the address's last full read finished; null before its first. */
  syncedAt: Date | null;
}

/** A movement the sync found, in or out, recorded under its claim's project and wallet. */
export type ObservedDepositInput = Omit<
  ObservedMovementRecord,
  "organizationId" | "projectId" | "custodyWalletId" | "walletId"
>;

/** How fresh a project's recorded deposits are, for the readers that asked for them. */
export interface DepositSyncState {
  status: DepositSyncStatus;
  /** The oldest last sync among the project's wallets, or null when one has never synced. */
  syncedAt: string | null;
}

const claimedRowSchema = z.object({
  custody_wallet_id: z.string(),
  wallet_id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  environment: z.enum(SDP_ENVIRONMENTS),
  address: z.string(),
  // Strict: a scan state this code cannot read fails the claim rather than restarting a scan
  // that would cover only the newest history.
  scan: walletScanSchema,
  status: z.enum(WALLET_DEPOSIT_SYNC_STATUSES),
  lease_token: z.string(),
  failures: z.coerce.number(),
  synced_at: z.union([z.null(), z.coerce.date()]),
});

function toClaimed(row: unknown): ClaimedWalletSync {
  const parsed = claimedRowSchema.parse(row);
  return {
    custodyWalletId: parsed.custody_wallet_id,
    walletId: parsed.wallet_id,
    organizationId: parsed.organization_id,
    projectId: parsed.project_id,
    environment: parsed.environment,
    address: parsed.address,
    scan: parsed.scan,
    status: parsed.status,
    leaseToken: parsed.lease_token,
    failures: parsed.failures,
    syncedAt: parsed.synced_at,
  };
}

/** `IN (...)` over a status set, with its values: statuses are never spelled in SQL here. */
function statusIn(column: string, statuses: readonly string[]): { sql: string; values: string[] } {
  return { sql: `${column} IN (${buildInClause(statuses.length)})`, values: [...statuses] };
}

/**
 * The status a claim leaves when `flagSql` says the chain changed since the last read: a `read`
 * address reopens as `reading` (`WALLET_DEPOSIT_SYNC_TRANSITIONS`), so a sync that then fails or
 * stops part way leaves it due; any other status stands.
 */
const REOPENED_FROM = WALLET_DEPOSIT_SYNC_TRANSITIONS.reading.filter(
  (status) => !WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES.some((unfinished) => unfinished === status)
);

function reopenedStatus(column: string, flagSql: string): { sql: string; values: string[] } {
  const from = statusIn(column, REOPENED_FROM);
  return {
    sql: `CASE WHEN ${flagSql} AND ${from.sql} THEN ? ELSE ${column} END`,
    values: [...from.values, "reading"],
  };
}

/**
 * The status a partial sync leaves: a first read stopped part way stays `unread`, a later one
 * reads `reading` (`WALLET_DEPOSIT_SYNC_TRANSITIONS`).
 */
function partialStatus(column: string): { sql: string; values: string[] } {
  const stays = statusIn(column, WALLET_DEPOSIT_SYNC_TRANSITIONS.unread);
  const reading = statusIn(column, WALLET_DEPOSIT_SYNC_TRANSITIONS.reading);
  return {
    sql: `CASE WHEN ${stays.sql} THEN ? WHEN ${reading.sql} THEN ? END`,
    values: [...stays.values, "unread", ...reading.values, "reading"],
  };
}

/** Wake notifications name at most this many wallets each, far under the 8000-byte payload cap. */
const WAKE_BATCH_SIZE = 50;

/**
 * Two active custody wallets of a project can share an address (two connections to one key).
 * They share its sync row; the lowest id reads it, and its deposits are recorded under that one:
 * `cw` is that one when no active twin with a lower id shares its address.
 */
const FIRST_OF_ADDRESS_SQL = `NOT EXISTS (
         SELECT 1 FROM custody_wallets twin
          WHERE twin.organization_id = cw.organization_id AND twin.project_id = cw.project_id
            AND twin.public_key = cw.public_key AND twin.status = 'active' AND twin.id < cw.id)`;

/**
 * The active custody wallets of a project in an environment, one per address
 * (`FIRST_OF_ADDRESS_SQL`): the addresses a read covers, each with the wallet that reads it.
 */
const PROJECT_WALLETS_SQL = `SELECT cw.id AS custody_wallet_id, cw.organization_id, cw.project_id,
       p.environment, cw.public_key
  FROM custody_wallets cw
  JOIN projects p ON p.id = cw.project_id AND p.organization_id = cw.organization_id
 WHERE cw.organization_id = ? AND cw.project_id = ? AND cw.status = 'active'
   AND cw.public_key IS NOT NULL AND LENGTH(cw.public_key) BETWEEN 32 AND 44
   AND ${FIRST_OF_ADDRESS_SQL}`;

/** The custody wallet that reads sync row `s`'s address now, as `cw`. */
const READER_JOIN = `JOIN custody_wallets cw ON cw.organization_id = s.organization_id
        AND cw.project_id = s.project_id AND cw.public_key = s.address
        AND cw.status = 'active' AND ${FIRST_OF_ADDRESS_SQL}`;

/** Columns a claim returns: the sync row, with the custody wallet that reads it (`READER_JOIN`). */
const CLAIM_RETURNING = `cw.id AS custody_wallet_id, cw.wallet_id, s.organization_id, s.project_id,
       s.environment, s.address, s.scan, s.status, s.lease_token, s.failures, s.synced_at`;

/** A claim's sync row, by its key: bind `rowKey(claim)`. */
const ROW_KEY = "organization_id = ? AND project_id = ? AND address = ?";

function rowKey(claim: ClaimedWalletSync): string[] {
  return [claim.organizationId, claim.projectId, claim.address];
}

/** How a sync hands its wallet back: read through, stopped part way, or failed. */
export const syncReleaseOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("synced") }),
  z.object({ kind: z.literal("partial"), resumeAfterMs: z.number().int().nonnegative() }),
  z.object({ kind: z.literal("failed"), error: z.string() }),
]);
export type SyncReleaseOutcome = z.infer<typeof syncReleaseOutcomeSchema>;

export interface WalletDepositSyncsRepository {
  /**
   * Ask for fresh deposits on a project's wallets: each address gets a sync row, wanted now.
   * Reads no chain and returns how fresh the recorded deposits are.
   */
  markWanted(params: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string | undefined;
    staleBeforeMs: number;
    /** A wallet synced within this long reads as current. */
    currentWithinMs: number;
    maxWallets: number;
  }): Promise<DepositSyncState>;
  /**
   * Claim addresses that are due, oldest sync first, each under a new lease: wanted ones, and any
   * with history still to read, whoever started it. An address no active custody wallet holds
   * is never claimed.
   */
  claimDue(params: {
    environment: SdpEnvironment;
    wantedSinceMs: number;
    staleBeforeMs: number;
    leaseMs: number;
    limit: number;
  }): Promise<ClaimedWalletSync[]>;
  /**
   * Claim the woken wallet's address, creating its sync row; null when another worker holds it
   * or no active custody wallet of the project holds the address.
   */
  claimWallet(params: {
    environment: SdpEnvironment;
    custodyWalletId: string;
    leaseMs: number;
    /** Claim only when the wallet is due: synced longer ago than this, or unfinished. Null claims it whatever its last sync. */
    dueBeforeMs: number | null;
  }): Promise<ClaimedWalletSync | null>;
  /**
   * Of `signatures`, the ones an SDP operation of the claim's project owns whole: any ledger row
   * but an observed one, or an Earn withdrawal whose provider delivered into the wallet under
   * that signature. Nothing of an owned transaction is recorded as a deposit.
   */
  ownedSignatures(claim: ClaimedWalletSync, signatures: readonly string[]): Promise<Set<string>>;
  /**
   * Of `mints`, the ones a deposit is recorded in: well known on the wallet's cluster, or the
   * project's own. At most one query, for the mints that are not well known.
   */
  recordableMints(claim: ClaimedWalletSync, mints: readonly string[]): Promise<Set<string>>;
  /**
   * Record a page of movements and the scan position after it in one transaction, only while the
   * lease is still this worker's. Movements whose transaction an SDP operation in the project
   * already owns are left out. Returns false when the lease was lost.
   */
  commitPage(params: {
    claim: ClaimedWalletSync;
    deposits: readonly ObservedDepositInput[];
    scan: WalletScan;
  }): Promise<boolean>;
  /**
   * Release the lease: a finished sync records its time and reads `read`, a partial one reads
   * `reading` and resumes after `resumeAfterMs`, a failed one backs off.
   */
  release(params: { claim: ClaimedWalletSync; outcome: SyncReleaseOutcome }): Promise<void>;
  /**
   * Delete the address's recorded movements whose transaction an SDP operation recorded since,
   * so the operation is the one row for it. Covers every deposit recorded since a week before
   * the address's last finished sync, however long ago that was. Returns how many were deleted.
   */
  deleteClaimedDeposits(claim: ClaimedWalletSync): Promise<number>;
}

/**
 * Ledger row `u` is an SDP operation's: any but an observed one (a recorded deposit, or a payment
 * request settled at its instruction).
 */
const OPERATION_ROW_SQL = (u: string) => `NOT (${u}.module = 'payments' AND EXISTS (
         SELECT 1 FROM payment_transfers own
          WHERE own.id = ${u}.module_id AND own.observed_at IS NOT NULL))`;

/**
 * The signatures, among `signatures`, of an SDP operation recorded in the project
 * (`OPERATION_ROW_SQL`). One indexed probe per source table through the ledger view.
 */
const OPERATION_SIGNATURES_SQL = (count: number) => `SELECT DISTINCT u.signature AS signature
  FROM unified_transactions u
 WHERE u.organization_id = ? AND u.project_id = ?
   AND u.signature IN (${buildInClause(count)})
   AND ${OPERATION_ROW_SQL("u")}`;

/**
 * An Earn withdrawal a provider settles delivers into the wallet in its own transaction, which
 * the ledger shows under the withdrawal's source signature. Its verified delivery signature is
 * the movement's too: `em` names the delivery's movement, by the organization's
 * destination-address index. The movement is this wallet's (or a twin's at its address), never
 * another project's at the same address; an Earn row's project stamp can be null or a sibling's,
 * so the custody wallet decides.
 */
const EARN_DELIVERY_SQL = `em.organization_id = ? AND em.environment = ? AND em.destination_address = ?
   AND em.custody_wallet_id IN (${TWIN_CUSTODY_WALLETS_SQL})
   AND em.provider_data -> 'providerSettlement' ->> 'outcome' = 'delivered'`;

const EARN_DELIVERY_SIGNATURES_SQL = (count: number) => `SELECT DISTINCT
       em.provider_data -> 'providerSettlement' ->> 'destinationSignature' AS signature
  FROM earn_movements em
 WHERE ${EARN_DELIVERY_SQL}
   AND em.provider_data -> 'providerSettlement' ->> 'destinationSignature' IN (${buildInClause(count)})`;

async function ownedSignatures(
  executor: DatabaseExecutor,
  claim: ClaimedWalletSync,
  signatures: readonly string[]
): Promise<Set<string>> {
  if (signatures.length === 0) return new Set();
  // One after the other: inside a transaction both run on its one connection anyway.
  const operations = await executor.queryMany<{ signature: string }>(
    OPERATION_SIGNATURES_SQL(signatures.length),
    [claim.organizationId, claim.projectId, ...signatures]
  );
  const deliveries = await executor.queryMany<{ signature: string }>(
    EARN_DELIVERY_SIGNATURES_SQL(signatures.length),
    [claim.organizationId, claim.environment, claim.address, claim.custodyWalletId, ...signatures]
  );
  return new Set([...operations, ...deliveries].map((row) => row.signature));
}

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
 * The deposit mints worth recording: SOL and the well-known tokens at their mint on the wallet's
 * cluster, which nobody else can take, and the project's own (`PROJECT_MINTS_SQL`). A catalogue
 * address on another cluster can hold an unrelated mint, so it is not well known here.
 */
async function recordableMints(
  tx: DatabaseExecutor,
  claim: ClaimedWalletSync,
  candidates: readonly string[]
): Promise<Set<string>> {
  const mints = [...new Set(candidates)];
  if (mints.length === 0) return new Set();
  const cluster = CLUSTER_BY_SDP_ENVIRONMENT[claim.environment];
  const recordable = new Set(
    mints.filter((mint) => WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.clusters.includes(cluster) === true)
  );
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

/** Movements one insert writes: 17,000 parameters, well under the 65,535 limit. */
export const DEPOSIT_INSERT_BATCH = 1_000;

/** Longest a failing wallet waits before its next try. */
const MAX_BACKOFF_SECONDS = 15 * 60;

export function createPostgresWalletDepositSyncsRepository(
  db: DatabaseClient
): WalletDepositSyncsRepository {
  return {
    async markWanted(params) {
      // One wallet names its address.
      const walletFilter =
        params.custodyWalletId === undefined
          ? ""
          : `AND cw.public_key = (SELECT me.public_key FROM custody_wallets me
                                   WHERE me.id = ? AND me.organization_id = cw.organization_id
                                     AND me.project_id = cw.project_id)`;
      const values: unknown[] = [params.organizationId, params.projectId];
      if (params.custodyWalletId !== undefined) values.push(params.custodyWalletId);
      const unfinished = statusIn("w.status", WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES);
      // The addresses never wanted first, then the least recently wanted, so a project with more
      // wallets than one read marks has every address marked in turn, even while some back off
      // and never finish a sync. An address that is due is named on the worker
      // channel (by the wallet that reads it) in the same statement, so its sync starts within
      // seconds, not at the next tick.
      const row = await db.queryOne<{ pending: boolean; synced_at: string | null }>(
        `WITH covered AS (
           ${PROJECT_WALLETS_SQL} ${walletFilter}
         ),
         -- The addresses this read marks; freshness is judged over every address it covers, so
         -- one outside the batch still part way through a read keeps the answer updating.
         wallets AS (
           SELECT * FROM covered c
            ORDER BY (SELECT s.wanted_at FROM wallet_deposit_syncs s
                       WHERE s.organization_id = c.organization_id
                         AND s.project_id = c.project_id AND s.address = c.public_key)
                     NULLS FIRST, c.public_key
            LIMIT ?
         ),
         wanted AS (
           INSERT INTO wallet_deposit_syncs
             (organization_id, project_id, environment, address, wanted_at)
           -- In address order, so two reads lock the rows they share in the same order.
           SELECT organization_id, project_id, environment, public_key, now() FROM wallets
            ORDER BY public_key
           ON CONFLICT (organization_id, project_id, address) DO UPDATE SET wanted_at = now()
             WHERE wallet_deposit_syncs.wanted_at IS NULL
                OR wallet_deposit_syncs.wanted_at < now() - interval '1 minute'
           RETURNING address, synced_at, status, woken_at
         ),
         -- An address wanted within the minute is not written again; the statement reads it as
         -- it stood before.
         marked AS (
           SELECT address, synced_at, status, woken_at FROM wanted
           UNION ALL
           SELECT s.address, s.synced_at, s.status, s.woken_at
             FROM wallet_deposit_syncs s
             JOIN covered c ON c.organization_id = s.organization_id
              AND c.project_id = s.project_id AND c.public_key = s.address
            WHERE NOT EXISTS (SELECT 1 FROM wanted WHERE wanted.address = s.address)
         ),
         judged AS (
           SELECT c.custody_wallet_id, w.synced_at, c.environment,
                  EXISTS (SELECT 1 FROM wallets b WHERE b.custody_wallet_id = c.custody_wallet_id)
                    AS marked_now,
                  (w.synced_at IS NULL OR ${unfinished.sql} OR w.woken_at IS NOT NULL)
                    AS unfinished,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS due,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS stale
             FROM covered c LEFT JOIN marked w ON w.address = c.public_key
         ),
         woken AS (
           SELECT pg_notify(?, json_build_object(
                    'environment', environment,
                    'walletIds', json_agg(custody_wallet_id)
                  )::text)
             FROM (SELECT custody_wallet_id, environment,
                          (row_number() OVER (ORDER BY custody_wallet_id) - 1) / ? AS batch
                     FROM judged WHERE marked_now AND (due OR unfinished)) due_wallets
            GROUP BY environment, batch
         )
         SELECT COALESCE(bool_or(unfinished OR stale), false) AS pending,
                sdp_format_timestamp(
                  CASE WHEN bool_and(synced_at IS NOT NULL) THEN min(synced_at) END
                ) AS synced_at,
                (SELECT count(*) FROM woken) AS woken
           FROM judged`,
        [
          ...values,
          params.maxWallets,
          ...unfinished.values,
          params.staleBeforeMs,
          params.currentWithinMs,
          DEPOSIT_SYNC_WANTED_CHANNEL,
          WAKE_BATCH_SIZE,
        ]
      );
      // The aggregate answers one row even when no wallet matched.
      if (row === null) throw new Error("deposit sync freshness read returned no row");
      return {
        status: row.pending ? "updating" : "current",
        syncedAt: row.synced_at,
      };
    },

    async claimDue(params) {
      const unfinished = statusIn("s.status", WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES);
      const reopened = reopenedStatus("s.status", "s.woken_at IS NOT NULL");
      const rows = await db.queryMany(
        `WITH due AS (
           SELECT s.organization_id, s.project_id, s.address FROM wallet_deposit_syncs s
            WHERE s.environment = ?
              AND EXISTS (SELECT 1 FROM custody_wallets held
                           WHERE held.organization_id = s.organization_id
                             AND held.project_id = s.project_id
                             AND held.public_key = s.address AND held.status = 'active')
              -- Wanted and due, or with history still to read whoever started it, or woken by
              -- a chain change it was held through: none is left for a reader to find.
              AND ((s.wanted_at > now() - make_interval(secs => ?::double precision / 1000)
                    AND (s.synced_at IS NULL
                         OR s.synced_at < now() - make_interval(secs => ?::double precision / 1000)))
                   OR ${unfinished.sql} OR s.woken_at IS NOT NULL)
              AND (s.retry_at IS NULL OR s.retry_at <= now())
              AND (s.lease_until IS NULL OR s.lease_until < now())
            ORDER BY s.synced_at NULLS FIRST, s.address
            LIMIT ?
            FOR UPDATE OF s SKIP LOCKED
         ),
         claimed AS (
           UPDATE wallet_deposit_syncs s
              SET lease_token = gen_random_uuid()::text,
                  lease_until = now() + make_interval(secs => ?::double precision / 1000),
                  status = ${reopened.sql}, woken_at = NULL,
                  updated_at = now()
             FROM due
            WHERE s.organization_id = due.organization_id AND s.project_id = due.project_id
              AND s.address = due.address
           RETURNING s.*
         )
         SELECT ${CLAIM_RETURNING} FROM claimed s ${READER_JOIN}`,
        [
          params.environment,
          params.wantedSinceMs,
          params.staleBeforeMs,
          ...unfinished.values,
          params.limit,
          params.leaseMs,
          ...reopened.values,
        ]
      );
      return rows.map(toClaimed);
    },

    async claimWallet(params) {
      const unfinished = statusIn("s.status", WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES);
      const chainChange = params.dueBeforeMs === null;
      // A chain change reopens an address read through (`reopenedStatus`), so a wake that fails
      // or stops part way stays due without a reader. So does one queued while another worker held
      // the address (`woken_at`), whichever claim takes it, as `claimDue` does.
      const reopened = reopenedStatus("s.status", "(?::boolean OR s.woken_at IS NOT NULL)");
      const row = await db.queryOne(
        `WITH address AS (
           SELECT me.organization_id, me.project_id, p.environment, me.public_key
             FROM custody_wallets me
             JOIN projects p ON p.id = me.project_id AND p.organization_id = me.organization_id
            WHERE me.id = ? AND p.environment = ?
              AND LENGTH(me.public_key) BETWEEN 32 AND 44
              AND EXISTS (SELECT 1 FROM custody_wallets held
                           WHERE held.organization_id = me.organization_id
                             AND held.project_id = me.project_id
                             AND held.public_key = me.public_key AND held.status = 'active')
         ),
         upserted AS (
           INSERT INTO wallet_deposit_syncs AS s
             (organization_id, project_id, environment, address, lease_token, lease_until)
           SELECT organization_id, project_id, environment, public_key, gen_random_uuid()::text,
                  now() + make_interval(secs => ?::double precision / 1000)
             FROM address
           ON CONFLICT (organization_id, project_id, address) DO UPDATE
              SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until,
                  status = ${reopened.sql}, woken_at = NULL,
                  updated_at = now()
            WHERE (s.lease_until IS NULL OR s.lease_until < now())
              -- An address backing off after a failure waits out its retry, whatever woke it.
              AND (s.retry_at IS NULL OR s.retry_at <= now())
              AND (?::double precision IS NULL
                   OR s.synced_at IS NULL
                   OR s.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                   OR ${unfinished.sql})
           RETURNING *
         )
         SELECT ${CLAIM_RETURNING} FROM upserted s ${READER_JOIN}`,
        [
          params.custodyWalletId,
          params.environment,
          params.leaseMs,
          chainChange,
          ...reopened.values,
          params.dueBeforeMs,
          params.dueBeforeMs,
          ...unfinished.values,
        ]
      );
      if (row !== null) return toClaimed(row);
      if (chainChange) {
        // Held by another worker or backing off: note the change, so the next claim reads the
        // address again even if the holder finishes before the change is finalized.
        await db.execute(
          `UPDATE wallet_deposit_syncs s
              SET woken_at = now(), updated_at = now()
             FROM custody_wallets me
             JOIN projects p ON p.id = me.project_id AND p.organization_id = me.organization_id
            WHERE me.id = ? AND p.environment = ?
              AND s.organization_id = me.organization_id AND s.project_id = me.project_id
              AND s.address = me.public_key`,
          [params.custodyWalletId, params.environment]
        );
      }
      return null;
    },

    async ownedSignatures(claim, signatures) {
      return ownedSignatures(db, claim, signatures);
    },

    async recordableMints(claim, mints) {
      return recordableMints(db, claim, mints);
    },

    async commitPage({ claim, deposits, scan }) {
      const receivers = await db.transaction(async (tx) => {
        const held = await tx.queryOne(
          `SELECT 1 AS held FROM wallet_deposit_syncs
            WHERE ${ROW_KEY} AND lease_token = ? AND lease_until > now()
            FOR UPDATE`,
          [...rowKey(claim), claim.leaseToken]
        );
        if (held === null) return null;
        const skipped = await insertDeposits(tx, claim, deposits);
        await tx.execute(
          `UPDATE wallet_deposit_syncs
              SET scan = ?::jsonb, updated_at = now()
            WHERE ${ROW_KEY} AND lease_token = ?`,
          [JSON.stringify(scan), ...rowKey(claim), claim.leaseToken]
        );
        return skipped;
      });
      if (receivers === null) return false;
      // After the page commits, never inside it: two wallets sending to each other would
      // otherwise lock each other's rows in opposite orders.
      await wakeReceivingWallets(db, claim, receivers);
      return true;
    },

    async release({ claim, outcome }) {
      switch (outcome.kind) {
        case "failed":
          await db.execute(
            `UPDATE wallet_deposit_syncs
                SET lease_token = NULL, lease_until = NULL, failures = failures + 1,
                    retry_at = now() + make_interval(secs => LEAST(?::integer, 15 * power(2, LEAST(failures, 10))::integer)),
                    last_error = LEFT(?, 500), updated_at = now()
              WHERE ${ROW_KEY} AND lease_token = ?`,
            [MAX_BACKOFF_SECONDS, outcome.error, ...rowKey(claim), claim.leaseToken]
          );
          return;
        case "partial": {
          // Not a backoff: a part-read wallet resumes within seconds, never in a tight loop.
          const status = partialStatus("status");
          await db.execute(
            `UPDATE wallet_deposit_syncs
                SET lease_token = NULL, lease_until = NULL, failures = 0, last_error = NULL,
                    status = ${status.sql},
                    retry_at = now() + make_interval(secs => ?::double precision / 1000),
                    updated_at = now()
              WHERE ${ROW_KEY} AND lease_token = ?`,
            [...status.values, outcome.resumeAfterMs, ...rowKey(claim), claim.leaseToken]
          );
          return;
        }
        case "synced": {
          const from = statusIn("status", WALLET_DEPOSIT_SYNC_TRANSITIONS.read);
          // From the worker's clock, like each account's `checkedAt`: the next round counts an
          // account read only after this instant, so the two must not come from different clocks.
          await db.execute(
            `UPDATE wallet_deposit_syncs
                SET lease_token = NULL, lease_until = NULL, failures = 0, retry_at = NULL,
                    last_error = NULL, status = ?, synced_at = ?::timestamptz,
                    updated_at = now()
              WHERE ${ROW_KEY} AND lease_token = ? AND ${from.sql}`,
            ["read", new Date().toISOString(), ...rowKey(claim), claim.leaseToken, ...from.values]
          );
          return;
        }
        default:
          return assertNever(outcome);
      }
    },

    async deleteClaimedDeposits(claim) {
      // An operation records its signature within minutes of the chain, so a deposit recorded a
      // week before the last finished sync is not waiting for one. Measured from that sync, not
      // from now, so an address nobody read for a month is still cleaned up when it is next read.
      return db.execute(
        `DELETE FROM payment_transfers pt
          WHERE pt.organization_id = ? AND pt.project_id = ?
            -- Recorded through this wallet or a twin at its address, in or out.
            AND (pt.custody_wallet_id = ? OR pt.destination_address = ? OR pt.source_address = ?)
            AND pt.observed_at IS NOT NULL
            AND pt.observed_at > COALESCE(
                  (SELECT s.synced_at FROM wallet_deposit_syncs s
                    WHERE s.organization_id = ? AND s.project_id = ? AND s.address = ?),
                  now()) - interval '7 days'
            AND NOT EXISTS (SELECT 1 FROM payment_requests pr WHERE pr.fulfilled_by_transfer_id = pt.id)
            AND (EXISTS (
                   SELECT 1 FROM unified_transactions u
                    WHERE u.organization_id = pt.organization_id AND u.project_id = pt.project_id
                      AND u.signature = pt.signature AND u.module_id <> pt.id
                      AND ${OPERATION_ROW_SQL("u")})
                 OR EXISTS (
                   SELECT 1 FROM earn_movements em
                    WHERE ${EARN_DELIVERY_SQL}
                      AND em.provider_data -> 'providerSettlement' ->> 'destinationSignature' = pt.signature))`,
        [
          claim.organizationId,
          claim.projectId,
          claim.custodyWalletId,
          claim.address,
          claim.address,
          ...rowKey(claim),
          claim.organizationId,
          claim.environment,
          claim.address,
          claim.custodyWalletId,
        ]
      );
    },
  };
}

/** The other addresses a page's outbound movements went to that their own syncs record. */
function receivingAddresses(
  claim: ClaimedWalletSync,
  movements: readonly ObservedDepositInput[]
): string[] {
  return [
    ...new Set(
      movements
        .filter(
          (movement) => movement.direction === "outbound" && movement.receiverRecords === true
        )
        .map((movement) => movement.destinationAddress)
        .filter((destination) => destination !== claim.address)
    ),
  ];
}

/**
 * A move into another of the project's wallets is recorded by that wallet's sync
 * (`receiverRecords`), so its sync is woken: an idle wallet nobody reads is claimed on the next
 * tick (`woken_at`), and the move is never left to a sync that does not come. Addresses that
 * are not an active wallet of the project are ignored.
 */
async function wakeReceivingWallets(
  db: DatabaseExecutor,
  claim: ClaimedWalletSync,
  receivers: readonly string[]
): Promise<void> {
  if (receivers.length === 0) return;
  await db.execute(
    `INSERT INTO wallet_deposit_syncs AS s
       (organization_id, project_id, environment, address, wanted_at, woken_at)
     SELECT DISTINCT cw.organization_id, cw.project_id, ?, cw.public_key, now(), now()
       FROM custody_wallets cw
      WHERE cw.organization_id = ? AND cw.project_id = ? AND cw.status = 'active'
        AND cw.public_key IN (${buildInClause(receivers.length)})
      -- In address order, so two wakes lock the rows they share in the same order.
      ORDER BY cw.public_key
     ON CONFLICT (organization_id, project_id, address) DO UPDATE
        SET wanted_at = now(), woken_at = now(), updated_at = now()`,
    [claim.environment, claim.organizationId, claim.projectId, ...receivers]
  );
}

/** Records a page's movements; returns the receiving addresses to wake (`wakeReceivingWallets`). */
async function insertDeposits(
  tx: DatabaseExecutor,
  claim: ClaimedWalletSync,
  deposits: readonly ObservedDepositInput[]
): Promise<string[]> {
  if (deposits.length === 0) return [];
  // Checked again at write time: an operation may have recorded its signature since the page's
  // read filtered owned signatures out.
  const owned = await ownedSignatures(tx, claim, [
    ...new Set(deposits.map((deposit) => deposit.signature)),
  ]);
  const mints = await recordableMints(
    tx,
    claim,
    deposits.map((deposit) => deposit.token)
  );
  const kept = deposits.filter(
    (deposit) => !owned.has(deposit.signature) && mints.has(deposit.token)
  );
  const recorded = kept.map((deposit) => ({
    ...deposit,
    organizationId: claim.organizationId,
    projectId: claim.projectId,
    custodyWalletId: claim.custodyWalletId,
    walletId: claim.walletId,
  }));
  // A statement per batch, all in the page's transaction: a page's transactions can hold any
  // number of movements, and one statement binds at most 65,535 parameters (17 a movement).
  for (let start = 0; start < recorded.length; start += DEPOSIT_INSERT_BATCH) {
    const insert = observedMovementsInsert(recorded.slice(start, start + DEPOSIT_INSERT_BATCH), {
      unlessOwned: false,
    });
    await tx.execute(insert.sql, insert.values);
  }
  return receivingAddresses(claim, kept);
}
