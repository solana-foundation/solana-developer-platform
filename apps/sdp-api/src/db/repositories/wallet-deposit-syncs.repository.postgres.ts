import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { assertNever } from "@sdp/types/payments";
import {
  DEPOSIT_SCAN_ACCOUNT_STATUSES,
  type DepositSyncStatus,
  WALLET_DEPOSIT_SYNC_TRANSITIONS,
  WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES,
} from "@sdp/types/unified-transactions";
import { CLUSTER_BY_SDP_ENVIRONMENT, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { buildInClause } from "@/db/postgres-utils";
import { DEPOSIT_SYNC_WANTED_CHANNEL } from "@/db/wallet-watch-notifications";
import { TWIN_CUSTODY_WALLETS_SQL } from "./custody-wallet-twins";
import { type ObservedMovementRecord, observedMovementInsert } from "./observed-movement-insert";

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
  account: z.enum(DEPOSIT_SCAN_ACCOUNT_STATUSES).default("open"),
  closedAt: z.string().nullable().default(null),
});
export type ReadingAddressScan = z.infer<typeof readingAddressScanSchema>;

/** An address read through to `until`: its next interval starts from the newest signature. */
export const currentAddressScanSchema = z.object({
  stage: z.literal("current"),
  until: z.string().nullable(),
  checkedAt: z.string(),
  account: z.enum(DEPOSIT_SCAN_ACCOUNT_STATUSES).default("open"),
  closedAt: z.string().nullable().default(null),
});

export const addressScanSchema = z.discriminatedUnion("stage", [
  foundAddressScanSchema,
  readingAddressScanSchema,
  currentAddressScanSchema,
]);
export type AddressScan = z.infer<typeof addressScanSchema>;

export const walletScanSchema = z.record(z.string(), addressScanSchema);
export type WalletScan = z.infer<typeof walletScanSchema>;

/** A wallet a worker holds, with the address and wallet ids its custody wallet has now. */
export interface ClaimedWalletSync {
  custodyWalletId: string;
  walletId: string;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  address: string;
  /** Empty when the wallet's address changed since the last scan: the claim starts it over. */
  scan: WalletScan;
  leaseToken: string;
  failures: number;
  /** When the wallet's last full read finished; null before its first. */
  syncedAt: Date | null;
}

/** One deposit to record: an inbound movement into a custody wallet, by instruction. */
/** A deposit the sync found, recorded under its claim's project and wallet. */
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
 * The rows other wallets of the project keep at `address`, as `t`: a condition on `t`. `row` is
 * the sync row being claimed (`s`) or inserted (`src`, whose address column is `public_key`).
 */
function twinScope(row: "s" | "src", address: string): string {
  return `t.organization_id = ${row}.organization_id AND t.project_id = ${row}.project_id
            AND t.environment = ${row}.environment AND t.address = ${address}
            AND t.custody_wallet_id <> ${row}.custody_wallet_id`;
}

/** One column of the twin row at `address` that `filter` keeps and was written most recently. */
function newestTwin(
  row: "s" | "src",
  column: "synced_at" | "status",
  address: string,
  filter = "true"
): string {
  return `(SELECT t.${column} FROM wallet_deposit_syncs t
          WHERE ${twinScope(row, address)} AND ${filter}
          ORDER BY t.updated_at DESC, t.custody_wallet_id DESC
          LIMIT 1)`;
}

/**
 * The scans of the twin rows at `address` that `filter` keeps, merged per scanned address with
 * the most recently written row winning; null when they name none. Workers for two wallets at one
 * address can overlap, so the newest row need not know every account an older one found: merging
 * keeps them all. Reading an address again costs RPC; dropping one can lose its deposits.
 */
function mergedTwinScans(row: "s" | "src", address: string, filter = "true"): string {
  return `(SELECT jsonb_object_agg(e.key, e.value ORDER BY t.updated_at, t.custody_wallet_id)
           FROM wallet_deposit_syncs t CROSS JOIN LATERAL jsonb_each(t.scan) e
          WHERE ${twinScope(row, address)} AND ${filter})`;
}

/**
 * Where a claimed row's scan starts. Twins at one address take turns reading it. A row with twin
 * rows written after it (they read the address since) merges in their scans, theirs winning per
 * scanned address, and takes the newest one's last full read; accounts only its own scan names
 * are kept. Its status stays its own when the newest twin's agrees, else `reading`. A changed address starts from its twins' scans, or over at `unread` when
 * there are none; otherwise a row keeps its own. With `chainChange` (binding one `?`, whether the
 * claim is a chain change) a read-through row reads `reading` until a sync finishes, adopted or
 * not, so a wake that stops part way stays due without a reader. `address` is the custody
 * wallet's address now.
 */
function claimScanColumns(address: string, chainChange: boolean): string {
  const newer = `(t.updated_at > s.updated_at OR s.address <> ${address})`;
  const adopt = `EXISTS (SELECT 1 FROM wallet_deposit_syncs t
                  WHERE ${twinScope("s", address)} AND ${newer})`;
  const own = `CASE WHEN s.address = ${address} THEN s.scan ELSE '{}'::jsonb END`;
  const ownStatus = `CASE WHEN s.address = ${address} THEN s.status ELSE 'unread' END`;
  // A merged scan holds both rows' work: it reads as the twin's status only when its own agrees,
  // and as `reading` otherwise, so outstanding work stays due until a sync finishes it.
  const twinStatus = newestTwin("s", "status", address, newer);
  const base = `CASE WHEN ${adopt}
                     THEN CASE WHEN ${ownStatus} = ${twinStatus} THEN ${ownStatus} ELSE 'reading' END
                     ELSE ${ownStatus} END`;
  const status = chainChange
    ? `CASE WHEN ?::boolean AND ${base} = 'read' THEN 'reading' ELSE ${base} END`
    : base;
  return `scan = CASE WHEN ${adopt}
                     THEN ${own} || COALESCE(${mergedTwinScans("s", address, newer)}, '{}'::jsonb)
                     ELSE ${own} END,
       synced_at = CASE WHEN ${adopt} THEN ${newestTwin("s", "synced_at", address, newer)}
                        ELSE s.synced_at END,
       status = ${status},
       address = ${address}`;
}

/** Wake notifications name at most this many wallets each, far under the 8000-byte payload cap. */
const WAKE_BATCH_SIZE = 50;

/**
 * Two active custody wallets of a project can share an address (two connections to one key).
 * One of them, the lowest id, syncs the address for both: `cw` is that one when no active twin
 * with a lower id shares its address.
 */
const FIRST_OF_ADDRESS_SQL = `NOT EXISTS (
         SELECT 1 FROM custody_wallets twin
          WHERE twin.organization_id = cw.organization_id AND twin.project_id = cw.project_id
            AND twin.public_key = cw.public_key AND twin.status = 'active' AND twin.id < cw.id)`;

/**
 * What a new sync row starts from: the scans of the other wallets of the project at the same
 * address (twins that read it before), merged (`mergedTwinScans`), and the last full read of the
 * one written most recently; nothing when there are none. Starting over, or forgetting that the
 * address finished its first full read, would cap it at a first sync's history and skip older
 * deposits. Joined as `inherited` to `src`, the row being inserted.
 */
const INHERITED_SYNC_JOIN = `LEFT JOIN LATERAL (
         SELECT ${mergedTwinScans("src", "src.public_key")} AS scan,
                ${newestTwin("src", "synced_at", "src.public_key")} AS synced_at
       ) inherited ON true`;

/**
 * The active custody wallets of a project in an environment, as sync rows would name them: one
 * per address (`FIRST_OF_ADDRESS_SQL`).
 */
const PROJECT_WALLETS_SQL = `SELECT cw.id AS custody_wallet_id, cw.organization_id, cw.project_id,
       p.environment, cw.public_key
  FROM custody_wallets cw
  JOIN projects p ON p.id = cw.project_id AND p.organization_id = cw.organization_id
 WHERE cw.organization_id = ? AND cw.project_id = ? AND cw.status = 'active'
   AND cw.public_key IS NOT NULL AND LENGTH(cw.public_key) BETWEEN 32 AND 44
   AND ${FIRST_OF_ADDRESS_SQL}`;

/** Columns a claim returns: the sync row with its custody wallet's current address and wallet. */
const CLAIM_RETURNING = `s.custody_wallet_id, cw.wallet_id, s.organization_id, s.project_id,
       s.environment, s.address, s.scan, s.lease_token, s.failures, s.synced_at`;

/** How a sync hands its wallet back: read through, stopped part way, or failed. */
export const syncReleaseOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("synced") }),
  z.object({ kind: z.literal("partial"), resumeAfterMs: z.number().int().nonnegative() }),
  z.object({ kind: z.literal("failed"), error: z.string() }),
]);
export type SyncReleaseOutcome = z.infer<typeof syncReleaseOutcomeSchema>;

export interface WalletDepositSyncsRepository {
  /**
   * Ask for fresh deposits on a project's wallets: each gets a sync row, wanted now. Reads no
   * chain and returns how fresh the recorded deposits are.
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
   * Claim wallets that are due, oldest sync first, each under a new lease: wanted ones, and any
   * with history still to read, whoever started it.
   */
  claimDue(params: {
    environment: SdpEnvironment;
    wantedSinceMs: number;
    staleBeforeMs: number;
    leaseMs: number;
    limit: number;
  }): Promise<ClaimedWalletSync[]>;
  /**
   * Claim the wallet that syncs the woken wallet's address (itself, or a twin at the same
   * address), creating its sync row; null when another worker holds it.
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
   * Record a page of deposits and the scan position after it in one transaction, only while the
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
   * Delete this wallet's recorded deposits whose transaction an SDP operation recorded since,
   * so the operation is the one row for it. Covers every deposit recorded since a week before
   * the wallet's last finished sync, however long ago that was. Returns how many were deleted.
   */
  deleteClaimedDeposits(claim: ClaimedWalletSync): Promise<number>;
}

/**
 * The signatures, among `signatures`, of an SDP operation recorded in the project: any ledger
 * row but an observed one (a recorded deposit, or a payment request settled at its instruction).
 * One indexed probe per source table through the ledger view.
 */
const OPERATION_SIGNATURES_SQL = (count: number) => `SELECT DISTINCT u.signature AS signature
  FROM unified_transactions u
 WHERE u.organization_id = ? AND u.project_id = ?
   AND u.signature IN (${buildInClause(count)})
   AND NOT (u.module = 'payments' AND EXISTS (
         SELECT 1 FROM payment_transfers own
          WHERE own.id = u.module_id AND own.observed_at IS NOT NULL))`;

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

/** Longest a failing wallet waits before its next try. */
const MAX_BACKOFF_SECONDS = 15 * 60;

export function createPostgresWalletDepositSyncsRepository(
  db: DatabaseClient
): WalletDepositSyncsRepository {
  return {
    async markWanted(params) {
      // One wallet names its address: the twin that syncs it is marked.
      const walletFilter =
        params.custodyWalletId === undefined
          ? ""
          : `AND cw.public_key = (SELECT me.public_key FROM custody_wallets me
                                   WHERE me.id = ? AND me.organization_id = cw.organization_id
                                     AND me.project_id = cw.project_id)`;
      const values: unknown[] = [params.organizationId, params.projectId];
      if (params.custodyWalletId !== undefined) values.push(params.custodyWalletId);
      const unfinished = statusIn("w.status", WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES);
      // The wallets least recently synced first, so a project with more wallets than one read
      // marks has every wallet marked in turn. A wallet that is due is named on the worker
      // channel in the same statement, so its sync starts within seconds, not at the next tick.
      const row = await db.queryOne<{ pending: boolean; synced_at: string | null }>(
        `WITH covered AS (
           ${PROJECT_WALLETS_SQL} ${walletFilter}
         ),
         -- The wallets this read marks; freshness is judged over every wallet it covers, so a
         -- wallet outside the batch still part way through a read keeps the answer updating.
         wallets AS (
           SELECT * FROM covered c
            ORDER BY (SELECT s.synced_at FROM wallet_deposit_syncs s
                       WHERE s.custody_wallet_id = c.custody_wallet_id)
                     NULLS FIRST, c.custody_wallet_id
            LIMIT ?
         ),
         wanted AS (
           INSERT INTO wallet_deposit_syncs
             (custody_wallet_id, organization_id, project_id, environment, address, wanted_at,
              scan, synced_at)
           SELECT src.custody_wallet_id, src.organization_id, src.project_id, src.environment,
                  src.public_key, now(), COALESCE(inherited.scan, '{}'::jsonb),
                  inherited.synced_at
             FROM wallets src ${INHERITED_SYNC_JOIN}
           ON CONFLICT (custody_wallet_id) DO UPDATE SET wanted_at = now()
             WHERE wallet_deposit_syncs.wanted_at IS NULL
                OR wallet_deposit_syncs.wanted_at < now() - interval '1 minute'
           RETURNING custody_wallet_id, address, synced_at, status
         ),
         -- A wallet wanted within the minute is not written again; the statement reads it as
         -- it stood before.
         marked AS (
           SELECT custody_wallet_id, address, synced_at, status FROM wanted
           UNION ALL
           SELECT s.custody_wallet_id, s.address, s.synced_at, s.status
             FROM wallet_deposit_syncs s JOIN covered USING (custody_wallet_id)
            WHERE NOT EXISTS (SELECT 1 FROM wanted WHERE wanted.custody_wallet_id = s.custody_wallet_id)
         ),
         judged AS (
           SELECT c.custody_wallet_id, w.synced_at, c.environment,
                  EXISTS (SELECT 1 FROM wallets b WHERE b.custody_wallet_id = c.custody_wallet_id)
                    AS marked_now,
                  (w.synced_at IS NULL
                   OR w.address IS DISTINCT FROM c.public_key
                   OR ${unfinished.sql}
                  ) AS unfinished,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS due,
                  (w.synced_at IS NULL
                   OR w.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                  ) AS stale
             FROM covered c LEFT JOIN marked w USING (custody_wallet_id)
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
      const rows = await db.queryMany(
        `WITH due AS (
           SELECT s.custody_wallet_id FROM wallet_deposit_syncs s
             JOIN custody_wallets cw ON cw.id = s.custody_wallet_id AND cw.status = 'active'
            WHERE s.environment = ?
              -- Wanted and due, or with history still to read whoever started it: a chain
              -- change whose last sync stopped part way is not left for a reader to find.
              AND ((s.wanted_at > now() - make_interval(secs => ?::double precision / 1000)
                    AND (s.synced_at IS NULL
                         OR s.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                         OR s.address <> cw.public_key))
                   OR ${unfinished.sql})
              AND (s.retry_at IS NULL OR s.retry_at <= now())
              AND (s.lease_until IS NULL OR s.lease_until < now())
            ORDER BY s.synced_at NULLS FIRST, s.custody_wallet_id
            LIMIT ?
            FOR UPDATE OF s SKIP LOCKED
         ),
         claimed AS (
           UPDATE wallet_deposit_syncs s
              SET lease_token = gen_random_uuid()::text,
                  lease_until = now() + make_interval(secs => ?::double precision / 1000),
                  ${claimScanColumns("cw.public_key", false)},
                  updated_at = now()
             FROM due JOIN custody_wallets cw ON cw.id = due.custody_wallet_id
            WHERE s.custody_wallet_id = due.custody_wallet_id
           RETURNING s.*
         )
         SELECT ${CLAIM_RETURNING}
           FROM claimed s
           JOIN custody_wallets cw ON cw.id = s.custody_wallet_id`,
        [
          params.environment,
          params.wantedSinceMs,
          params.staleBeforeMs,
          ...unfinished.values,
          params.limit,
          params.leaseMs,
        ]
      );
      return rows.map(toClaimed);
    },

    async claimWallet(params) {
      const unfinished = statusIn("s.status", WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES);
      const row = await db.queryOne(
        `WITH wallet AS (
           SELECT cw.id AS custody_wallet_id, cw.organization_id, cw.project_id, p.environment,
                  cw.public_key
             FROM custody_wallets me
             JOIN custody_wallets cw ON cw.organization_id = me.organization_id
              AND cw.project_id = me.project_id AND cw.public_key = me.public_key
             JOIN projects p ON p.id = cw.project_id AND p.organization_id = cw.organization_id
            WHERE me.id = ? AND p.environment = ? AND cw.status = 'active'
              AND LENGTH(cw.public_key) BETWEEN 32 AND 44
              AND ${FIRST_OF_ADDRESS_SQL}
         ),
         upserted AS (
           INSERT INTO wallet_deposit_syncs AS s
             (custody_wallet_id, organization_id, project_id, environment, address,
              lease_token, lease_until, scan, synced_at)
           SELECT src.custody_wallet_id, src.organization_id, src.project_id, src.environment,
                  src.public_key, gen_random_uuid()::text,
                  now() + make_interval(secs => ?::double precision / 1000),
                  COALESCE(inherited.scan, '{}'::jsonb), inherited.synced_at
             FROM wallet src ${INHERITED_SYNC_JOIN}
           ON CONFLICT (custody_wallet_id) DO UPDATE
              SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until,
                  ${claimScanColumns("EXCLUDED.address", true)},
                  updated_at = now()
            WHERE (s.lease_until IS NULL OR s.lease_until < now())
              -- A wallet backing off after a failure waits out its retry, whatever woke it.
              AND (s.retry_at IS NULL OR s.retry_at <= now())
              AND (?::double precision IS NULL
                   OR s.synced_at IS NULL
                   OR s.synced_at < now() - make_interval(secs => ?::double precision / 1000)
                   OR ${unfinished.sql}
                   OR s.address <> EXCLUDED.address)
           RETURNING *
         )
         SELECT ${CLAIM_RETURNING}
           FROM upserted s JOIN custody_wallets cw ON cw.id = s.custody_wallet_id`,
        [
          params.custodyWalletId,
          params.environment,
          params.leaseMs,
          params.dueBeforeMs === null,
          params.dueBeforeMs,
          params.dueBeforeMs,
          ...unfinished.values,
        ]
      );
      return row === null ? null : toClaimed(row);
    },

    async ownedSignatures(claim, signatures) {
      return ownedSignatures(db, claim, signatures);
    },

    async recordableMints(claim, mints) {
      return recordableMints(db, claim, mints);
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
              SET scan = ?::jsonb, updated_at = now()
            WHERE custody_wallet_id = ? AND lease_token = ?`,
          [JSON.stringify(scan), claim.custodyWalletId, claim.leaseToken]
        );
        return true;
      });
    },

    async release({ claim, outcome }) {
      switch (outcome.kind) {
        case "failed":
          await db.execute(
            `UPDATE wallet_deposit_syncs
                SET lease_token = NULL, lease_until = NULL, failures = failures + 1,
                    retry_at = now() + make_interval(secs => LEAST(?::integer, 15 * power(2, LEAST(failures, 10))::integer)),
                    last_error = LEFT(?, 500), updated_at = now()
              WHERE custody_wallet_id = ? AND lease_token = ?`,
            [MAX_BACKOFF_SECONDS, outcome.error, claim.custodyWalletId, claim.leaseToken]
          );
          return;
        case "partial": {
          // Not a backoff: a part-read wallet resumes within seconds, never in a tight loop.
          const from = statusIn("status", WALLET_DEPOSIT_SYNC_TRANSITIONS.reading);
          await db.execute(
            `UPDATE wallet_deposit_syncs
                SET lease_token = NULL, lease_until = NULL, failures = 0, last_error = NULL,
                    status = 'reading',
                    retry_at = now() + make_interval(secs => ?::double precision / 1000),
                    updated_at = now()
              WHERE custody_wallet_id = ? AND lease_token = ? AND ${from.sql}`,
            [outcome.resumeAfterMs, claim.custodyWalletId, claim.leaseToken, ...from.values]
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
                    last_error = NULL, status = 'read', synced_at = ?::timestamptz,
                    updated_at = now()
              WHERE custody_wallet_id = ? AND lease_token = ? AND ${from.sql}`,
            [new Date().toISOString(), claim.custodyWalletId, claim.leaseToken, ...from.values]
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
      // from now, so a wallet nobody read for a month is still cleaned up when it is next read.
      return db.execute(
        `DELETE FROM payment_transfers pt
          WHERE pt.organization_id = ? AND pt.project_id = ?
            -- Recorded through this wallet or a twin at its address.
            AND (pt.custody_wallet_id = ? OR pt.destination_address = ?)
            AND pt.observed_at IS NOT NULL
            AND pt.observed_at > COALESCE(
                  (SELECT s.synced_at FROM wallet_deposit_syncs s WHERE s.custody_wallet_id = ?),
                  now()) - interval '7 days'
            AND NOT EXISTS (SELECT 1 FROM payment_requests pr WHERE pr.fulfilled_by_transfer_id = pt.id)
            AND (EXISTS (
                   SELECT 1 FROM unified_transactions u
                    WHERE u.organization_id = pt.organization_id AND u.project_id = pt.project_id
                      AND u.signature = pt.signature AND u.module_id <> pt.id
                      AND NOT (u.module = 'payments' AND EXISTS (
                            SELECT 1 FROM payment_transfers own
                             WHERE own.id = u.module_id AND own.observed_at IS NOT NULL)))
                 OR EXISTS (
                   SELECT 1 FROM earn_movements em
                    WHERE ${EARN_DELIVERY_SQL}
                      AND em.provider_data -> 'providerSettlement' ->> 'destinationSignature' = pt.signature))`,
        [
          claim.organizationId,
          claim.projectId,
          claim.custodyWalletId,
          claim.address,
          claim.custodyWalletId,
          claim.organizationId,
          claim.environment,
          claim.address,
          claim.custodyWalletId,
        ]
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
  for (const deposit of deposits) {
    if (owned.has(deposit.signature) || !mints.has(deposit.token)) continue;
    const insert = observedMovementInsert(
      {
        ...deposit,
        organizationId: claim.organizationId,
        projectId: claim.projectId,
        custodyWalletId: claim.custodyWalletId,
        walletId: claim.walletId,
      },
      { unlessOwned: false }
    );
    await tx.execute(insert.sql, insert.values);
  }
}
