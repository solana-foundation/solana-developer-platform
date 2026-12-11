import type {
  ClosedUnpaidPaymentRequestStatus,
  PaymentRequestLifecycleEvent,
  PaymentRequestStatus,
} from "@sdp/types/payments";
import {
  normalizeNullableStoredTimestamp,
  normalizeStoredTimestamp,
  parseStoredTimestamp,
} from "@sdp/types/timestamps";
import { z } from "zod";
import { withPaymentRequestChangeHint } from "@/db/change-notifications";
import type { DatabaseClient as AppDb } from "@/db/client";
import { paymentRequestExpiryTextSql } from "@/db/postgres-utils";
import { internalError } from "@/lib/errors";
import { parseNullableCustodyWalletId } from "./payment-execution-identity";
import type {
  AdvanceSignatureScanInput,
  CancelPaymentRequestInput,
  CreatePaymentRequestInput,
  ListPaymentRequestsInput,
  ListPaymentRequestsResult,
  MarkClosedPaymentRequestPaidInput,
  MarkPaymentRequestInput,
  PaymentRequestRow,
  PaymentRequestsRepository,
} from "./payment-requests.repository";
import {
  generatePaymentRequestId,
  generatePaymentRequestPublicToken,
  generatePaymentRequestReference,
  SETTLEMENT_BLOCKED_REASONS,
} from "./payment-requests.repository";

// An explicit projection keeps prepared result types stable when the next
// rollout adds native timestamp columns to payment_requests.
const paymentRequestColumns = [
  "id",
  "public_token",
  "organization_id",
  "project_id",
  "custody_wallet_id",
  "wallet_id",
  "destination_address",
  "token",
  "amount",
  "reference",
  "status",
  "fulfilled_by_transfer_id",
  "canceled_by_api_key_id",
  "canceled_by_user_id",
  "canceled_at",
  "lifecycle",
  "created_by",
  "created_at",
  "updated_at",
  "last_checked_at",
  "last_verified_at",
  "settlement_blocked_reason",
  "paid_late",
  "signature_scan_cursor",
  "signature_scan_before",
  "signature_scan_progress",
  "signature_scan_cycle_had_retry",
  "signature_scan_stuck_signature",
  "signature_scan_stuck_since",
  "sponsored_tx_last_valid_block_height",
];
const PAYMENT_REQUEST_COLUMNS = `${paymentRequestColumns.join(", ")}, ${paymentRequestExpiryTextSql()} AS expires_at`;
const QUALIFIED_PAYMENT_REQUEST_COLUMNS = `${paymentRequestColumns.map((column) => `pr.${column}`).join(", ")}, ${paymentRequestExpiryTextSql("pr.")} AS expires_at`;

const reconcilerColumnsSchema = z.object({
  project_id: z.string(),
  expires_at: z.string().nullable(),
  last_checked_at: z.string().nullable(),
  last_verified_at: z.string().nullable(),
  settlement_blocked_reason: z.enum(SETTLEMENT_BLOCKED_REASONS).nullable(),
  paid_late: z.boolean(),
  signature_scan_cursor: z.string().nullable(),
  signature_scan_before: z.string().nullable(),
  signature_scan_progress: z.string().nullable(),
  signature_scan_cycle_had_retry: z.boolean(),
  signature_scan_stuck_signature: z.string().nullable(),
  signature_scan_stuck_since: z.string().nullable(),
  canceled_at: z.string().nullable(),
  canceled_by_api_key_id: z.string().nullable(),
  canceled_by_user_id: z.string().nullable(),
  sponsored_tx_last_valid_block_height: z.coerce.bigint().nullable(),
});

function mapPaymentRequestRow(row: Record<string, unknown>): PaymentRequestRow {
  const parsed = reconcilerColumnsSchema.safeParse(row);
  if (!parsed.success) {
    throw internalError("payment request row has malformed reconciler columns");
  }
  const reconciler = parsed.data;
  return {
    id: row.id as string,
    public_token: row.public_token as string,
    organization_id: row.organization_id as string,
    project_id: reconciler.project_id,
    custody_wallet_id: parseNullableCustodyWalletId(row.custody_wallet_id),
    wallet_id: row.wallet_id as string,
    destination_address: row.destination_address as string,
    token: row.token as string,
    amount: row.amount as string,
    reference: row.reference as string,
    status: row.status as PaymentRequestStatus,
    expires_at: normalizeNullableStoredTimestamp(reconciler.expires_at),
    fulfilled_by_transfer_id: row.fulfilled_by_transfer_id as string | null,
    canceled_by_api_key_id: reconciler.canceled_by_api_key_id,
    canceled_by_user_id: reconciler.canceled_by_user_id,
    canceled_at: reconciler.canceled_at,
    lifecycle: row.lifecycle as PaymentRequestLifecycleEvent[],
    created_by: row.created_by as string | null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    last_checked_at: reconciler.last_checked_at,
    last_verified_at: reconciler.last_verified_at,
    settlement_blocked_reason: reconciler.settlement_blocked_reason,
    paid_late: reconciler.paid_late,
    signature_scan_cursor: reconciler.signature_scan_cursor,
    signature_scan_before: reconciler.signature_scan_before,
    signature_scan_progress: reconciler.signature_scan_progress,
    signature_scan_cycle_had_retry: reconciler.signature_scan_cycle_had_retry,
    signature_scan_stuck_signature: reconciler.signature_scan_stuck_signature,
    signature_scan_stuck_since: reconciler.signature_scan_stuck_since,
    sponsored_tx_last_valid_block_height: reconciler.sponsored_tx_last_valid_block_height,
  };
}

/** Display corrupt historical expiries as unavailable without making the request payable. */
function mapListedPaymentRequestRow(row: Record<string, unknown>): PaymentRequestRow {
  const expiry = z.string().nullable().parse(row.expires_at);
  if (expiry !== null && !Number.isFinite(parseStoredTimestamp(expiry))) {
    return mapPaymentRequestRow({
      ...row,
      expires_at: null,
      status: row.status === "awaiting_payment" ? "expired" : row.status,
    });
  }
  return mapPaymentRequestRow(row);
}

/**
 * Settle a request that closed without a payment, compare-and-set from the status it closed in.
 * The rest of the row, who canceled it and when included, stays as it was.
 *
 * @param db - The client to run on: the root client or the settlement's transaction.
 * @param input - The request, its settling transfer, and whether the payment landed late.
 * @param from - The closed status the request must still be in.
 * @returns The paid row, or null when the request was no longer in `from`.
 */
async function markClosedPaymentRequestPaid(
  db: AppDb,
  input: MarkClosedPaymentRequestPaidInput,
  from: ClosedUnpaidPaymentRequestStatus
): Promise<PaymentRequestRow | null> {
  const row = await db
    .prepare(
      withPaymentRequestChangeHint(`UPDATE payment_requests
         SET status = 'paid',
             paid_late = ?,
             fulfilled_by_transfer_id = ?,
             lifecycle = lifecycle || jsonb_build_array(
               jsonb_build_object('status', 'paid', 'at', sdp_iso_now())
             ),
             last_checked_at = sdp_iso_now(),
             last_verified_at = sdp_iso_now(),
             signature_scan_stuck_signature = NULL,
             signature_scan_stuck_since = NULL,
             updated_at = sdp_iso_now()
       WHERE id = ?
         AND organization_id = ?
         AND project_id = ?
         AND status = ?
       RETURNING ${PAYMENT_REQUEST_COLUMNS}`)
    )
    .bind(
      input.paidLate,
      input.fulfilledByTransferId,
      input.requestId,
      input.organizationId,
      input.projectId,
      from
    )
    .first<Record<string, unknown>>();
  return row ? mapPaymentRequestRow(row) : null;
}

// During the backfill, a missing typed value can still represent a real expiry.
function expiryInstantSql(qualifier: "" | "pr." = ""): string {
  return `COALESCE(${qualifier}expires_at_ts, sdp_try_parse_timestamp(${qualifier}expires_at))`;
}

function noExpirySql(qualifier: "" | "pr." = ""): string {
  return `(${qualifier}expires_at_ts IS NULL AND ${qualifier}expires_at IS NULL)`;
}

function liveExpirySql(qualifier: "" | "pr." = ""): string {
  return `(${noExpirySql(qualifier)} OR ${expiryInstantSql(qualifier)} > now())`;
}

const QUALIFIED_EXPIRY = expiryInstantSql("pr.");
const CREATED_INSTANT = "sdp_try_parse_timestamp(pr.created_at)";
const LAST_CHECKED_INSTANT = "sdp_try_parse_timestamp(pr.last_checked_at)";
const LAST_VERIFIED_INSTANT = "sdp_try_parse_timestamp(pr.last_verified_at)";
// An unreadable check time needs another check. Each attempt writes a fresh timestamp.
const CHECK_DUE = `(${LAST_CHECKED_INSTANT} >= ?::timestamptz) IS NOT TRUE`;
const CANONICAL_CHECK_DUE = "(pr.last_checked_at IS NULL OR pr.last_checked_at < ?)";
const CANONICAL_CHECK_ORDER = "pr.last_checked_at ASC NULLS FIRST, pr.created_at ASC, pr.id ASC";
const CHECK_ORDER = `${LAST_CHECKED_INSTANT} ASC NULLS FIRST, ${CREATED_INSTANT} ASC NULLS LAST, pr.id ASC`;
// Matches the predicate of idx_payment_requests_awaiting_legacy_clocks.
const HAS_LEGACY_CLOCKS = `(
  pr.last_checked_at IS DISTINCT FROM sdp_format_timestamp(${LAST_CHECKED_INSTANT})
  OR pr.created_at IS DISTINCT FROM sdp_format_timestamp(${CREATED_INSTANT})
)`;
const PENDING_TYPED_EXPIRY = "pr.expires_at_ts IS NULL AND pr.expires_at IS NOT NULL";
// Keep the native bounds directly indexable. An offset on a legacy row can
// shift its displayed date by a day, so widen the fallback text bounds.
const LAPSED_PAYMENT_REQUEST_EXPIRY = `(
  pr.expires_at_ts <= now()
  OR (${PENDING_TYPED_EXPIRY}
      AND pr.expires_at < left(sdp_format_timestamp(now() + interval '48 hours'), 10)
      AND sdp_try_parse_timestamp(pr.expires_at) <= now())
)`;
const LAPSED_SCOPE = `FROM payment_requests pr
  JOIN projects p ON p.id = pr.project_id
  WHERE p.environment = ?
    AND pr.status = 'awaiting_payment'
    AND ${LAPSED_PAYMENT_REQUEST_EXPIRY}`;
const LAPSED_CHECK_ORDER = `${LAST_CHECKED_INSTANT} ASC NULLS FIRST, expiry_instant ASC, pr.id ASC`;
const CANCELED_INSTANT = "sdp_try_parse_timestamp(pr.canceled_at)";
const LATE_WATCH_WINDOW = `(
  (pr.status = 'expired' AND (
    pr.expires_at_ts >= ?::timestamptz
    OR (${PENDING_TYPED_EXPIRY} AND pr.expires_at >= ?
        AND sdp_try_parse_timestamp(pr.expires_at) >= ?::timestamptz)
    OR (pr.signature_scan_stuck_signature IS NOT NULL
        AND (${noExpirySql("pr.")} OR ${QUALIFIED_EXPIRY} IS NOT NULL))
  ))
  OR (pr.status = 'canceled' AND (
    (pr.canceled_at >= ? AND ${CANCELED_INSTANT} >= ?::timestamptz)
    OR (pr.signature_scan_stuck_signature IS NOT NULL AND ${CANCELED_INSTANT} IS NOT NULL)
  ))
)`;

function lateWatchBounds(closedSince: string): string[] {
  const priorDay = new Date(parseStoredTimestamp(closedSince) - 86_400_000);
  // A lower bound outside the four-digit years cannot be used lexically.
  const year = priorDay.getUTCFullYear();
  const day = year >= 0 && year <= 9999 ? priorDay.toISOString().slice(0, 10) : "";
  return [closedSince, day, closedSince, day, closedSince];
}

// Canonical strings sort chronologically in the existing index. Take the
// oldest batch from each group before merging them by instant.
function awaitingCheckBatchSql({
  scope,
  canonicalDue,
  legacyDue,
  canonicalOrder,
  instantOrder,
  columns = QUALIFIED_PAYMENT_REQUEST_COLUMNS,
}: {
  scope: string;
  canonicalDue: string;
  legacyDue: string;
  canonicalOrder: string;
  instantOrder: string;
  columns?: string;
}): string {
  return `SELECT * FROM (
    (SELECT ${columns} ${scope}
        AND NOT ${HAS_LEGACY_CLOCKS} AND ${canonicalDue}
      ORDER BY ${canonicalOrder}
      LIMIT ?)
    UNION ALL
    (SELECT ${columns} ${scope}
        AND ${HAS_LEGACY_CLOCKS} AND ${legacyDue}
      ORDER BY ${instantOrder}
      LIMIT ?)
  ) pr
  ORDER BY ${instantOrder}
  LIMIT ?`;
}

function paymentRequestStatusFilter(status: PaymentRequestStatus | undefined): {
  sql: string;
  binds: string[];
} {
  switch (status) {
    case undefined:
      return { sql: "TRUE", binds: [] };
    case "awaiting_payment":
      return {
        sql: `status = 'awaiting_payment' AND ${liveExpirySql()}`,
        binds: [],
      };
    case "expired":
      return {
        sql: `(status = 'expired' OR (status = 'awaiting_payment' AND NOT ${noExpirySql()}
                 AND COALESCE(${expiryInstantSql()} <= now(), true)))`,
        binds: [],
      };
    default:
      return { sql: "status = ?", binds: [status] };
  }
}

export function createPostgresPaymentRequestsRepository(db: AppDb): PaymentRequestsRepository {
  return {
    async createPaymentRequest(input: CreatePaymentRequestInput) {
      const id = generatePaymentRequestId();
      const publicToken = generatePaymentRequestPublicToken();
      const reference = await generatePaymentRequestReference();
      const expiry = normalizeNullableStoredTimestamp(input.expiresAt);

      return db.transaction(async (tx) => {
        const row = await tx
          .prepare(
            `INSERT INTO payment_requests (
               id,
               public_token,
               organization_id,
               project_id,
               custody_wallet_id,
               wallet_id,
               destination_address,
               token,
               amount,
               reference,
               expires_at_ts,
               created_by,
               lifecycle
             ) VALUES (
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, sdp_parse_timestamp(?), ?,
               jsonb_build_array(jsonb_build_object('status', 'awaiting_payment', 'at', sdp_iso_now()))
             )
             RETURNING ${paymentRequestColumns.join(", ")},
               sdp_format_timestamp(expires_at_ts) AS expires_at, payment_requests.expires_at AS legacy_expiry`
          )
          .bind(
            id,
            publicToken,
            input.organizationId,
            input.projectId,
            input.custodyWalletId,
            input.walletId,
            input.destinationAddress,
            input.token,
            input.amount,
            reference,
            expiry,
            input.createdBy
          )
          .first<Record<string, unknown>>();

        if (!row) {
          throw internalError("payment_requests INSERT ... RETURNING returned no row");
        }
        // The text-first trigger would discard a native expiry and leave the
        // request payable indefinitely. Require both columns before committing.
        if (row.expires_at !== expiry || row.legacy_expiry !== expiry) {
          throw internalError(
            "payment request expiry did not round-trip through the compatibility mirror"
          );
        }
        return mapPaymentRequestRow(row);
      });
    },

    async markPaymentRequest(input: MarkPaymentRequestInput) {
      const row = await db
        .prepare(
          withPaymentRequestChangeHint(`UPDATE payment_requests
             SET status = ?,
                 fulfilled_by_transfer_id = COALESCE(?, fulfilled_by_transfer_id),
                 paid_late = ?,
                 lifecycle = lifecycle || jsonb_build_array(
                   jsonb_build_object('status', ?::text, 'at', sdp_iso_now())
                 ),
                 last_checked_at = sdp_iso_now(),
                 last_verified_at = CASE WHEN ?::boolean THEN sdp_iso_now() ELSE last_verified_at END,
                 signature_scan_stuck_signature = CASE WHEN ?::text = 'paid' THEN NULL ELSE signature_scan_stuck_signature END,
                 signature_scan_stuck_since = CASE WHEN ?::text = 'paid' THEN NULL ELSE signature_scan_stuck_since END,
                 updated_at = sdp_iso_now()
           WHERE id = ?
             AND organization_id = ?
             AND project_id = ?
             AND status = 'awaiting_payment'
           RETURNING ${PAYMENT_REQUEST_COLUMNS}`)
        )
        .bind(
          input.status,
          input.fulfilledByTransferId,
          input.paidLate,
          input.status,
          input.chainRead,
          input.status,
          input.status,
          input.requestId,
          input.organizationId,
          input.projectId
        )
        .first<Record<string, unknown>>();

      return row ? mapPaymentRequestRow(row) : null;
    },

    async cancelPaymentRequest(input: CancelPaymentRequestInput) {
      const row = await db
        .prepare(
          // A sponsored transaction is a bearer instrument until its blockhash expires: the
          // request stays open while one can still land, as the expiry lane holds a lapsed one.
          withPaymentRequestChangeHint(`UPDATE payment_requests
             SET status = 'canceled',
                 canceled_by_api_key_id = ?,
                 canceled_by_user_id = ?,
                 canceled_at = sdp_iso_now(),
                 lifecycle = lifecycle || jsonb_build_array(
                   jsonb_build_object('status', 'canceled', 'at', sdp_iso_now())
                 ),
                 updated_at = sdp_iso_now()
           WHERE id = ?
             AND organization_id = ?
             AND project_id = ?
             AND status = 'awaiting_payment'
             AND ${liveExpirySql()}
             AND (
               sponsored_tx_last_valid_block_height IS NULL
               OR sponsored_tx_last_valid_block_height < ?::bigint
             )
           RETURNING ${PAYMENT_REQUEST_COLUMNS}`)
        )
        .bind(
          input.canceledBy.apiKeyId,
          input.canceledBy.userId,
          input.requestId,
          input.organizationId,
          input.projectId,
          input.liveClaimMinLastValidBlockHeight === null
            ? null
            : input.liveClaimMinLastValidBlockHeight.toString()
        )
        .first<Record<string, unknown>>();
      return row ? mapPaymentRequestRow(row) : null;
    },

    async getPaymentRequestById(params) {
      const row = await db
        .prepare(
          `SELECT ${PAYMENT_REQUEST_COLUMNS} FROM payment_requests
             WHERE id = ?
               AND organization_id = ?
               AND project_id = ?`
        )
        .bind(params.requestId, params.organizationId, params.projectId)
        .first<Record<string, unknown>>();
      return row ? mapPaymentRequestRow(row) : null;
    },

    async claimSponsoredTransactionWindow(params) {
      const row = await db
        .prepare(
          `UPDATE payment_requests
             SET sponsored_tx_account = ?,
                 sponsored_tx_unsigned = ?,
                 sponsored_tx_signed = NULL,
                 sponsored_tx_last_valid_block_height = ?,
                 updated_at = sdp_iso_now()
           WHERE id = ?
             AND status = 'awaiting_payment'
             AND ${liveExpirySql()}
             AND (
               sponsored_tx_last_valid_block_height IS NULL
               OR sponsored_tx_last_valid_block_height < ?
             )
           RETURNING id`
        )
        .bind(
          params.account,
          params.unsignedTransaction,
          params.lastValidBlockHeight.toString(),
          params.requestId,
          params.currentBlockHeight.toString()
        )
        .first<{ id: string }>();
      return row !== null;
    },

    async getSponsoredTransactionClaim(requestId) {
      const row = await db
        .prepare(
          `SELECT status, sponsored_tx_account, sponsored_tx_unsigned, sponsored_tx_signed,
                  sponsored_tx_last_valid_block_height
             FROM payment_requests
            WHERE id = ?`
        )
        .bind(requestId)
        .first<{
          status: PaymentRequestStatus;
          sponsored_tx_account: string | null;
          sponsored_tx_unsigned: string | null;
          sponsored_tx_signed: string | null;
          sponsored_tx_last_valid_block_height: string | number | null;
        }>();
      if (!row || row.sponsored_tx_account === null) {
        return null;
      }
      if (row.sponsored_tx_unsigned === null || row.sponsored_tx_last_valid_block_height === null) {
        throw internalError("payment_requests sponsored claim row is missing claim fields");
      }
      return {
        requestStatus: row.status,
        account: row.sponsored_tx_account,
        unsignedTransaction: row.sponsored_tx_unsigned,
        signedTransaction: row.sponsored_tx_signed,
        lastValidBlockHeight: BigInt(row.sponsored_tx_last_valid_block_height),
      };
    },

    async storeSponsoredTransactionSignature(params) {
      const changed = await db
        .prepare(
          // A request that settled or closed while the sponsor signed keeps no signed claim to serve.
          `UPDATE payment_requests
             SET sponsored_tx_signed = ?, updated_at = sdp_iso_now()
           WHERE id = ?
             AND status = 'awaiting_payment'
             AND sponsored_tx_account = ?
             AND sponsored_tx_unsigned = ?
             AND sponsored_tx_signed IS NULL`
        )
        .bind(
          params.signedTransaction,
          params.requestId,
          params.account,
          params.unsignedTransaction
        )
        .run();
      return changed > 0;
    },

    async getPaymentRequestByPublicToken(publicToken) {
      const row = await db
        .prepare(`SELECT ${PAYMENT_REQUEST_COLUMNS} FROM payment_requests WHERE public_token = ?`)
        .bind(publicToken)
        .first<Record<string, unknown>>();
      return row ? mapPaymentRequestRow(row) : null;
    },

    async listPaymentRequests(
      params: ListPaymentRequestsInput
    ): Promise<ListPaymentRequestsResult> {
      const filter = paymentRequestStatusFilter(params.status);
      const where = `WHERE organization_id = ? AND project_id = ? AND ${filter.sql}`;
      const scopeBinds = [params.organizationId, params.projectId, ...filter.binds];

      const [rowsResult, countRow] = await Promise.all([
        db
          .prepare(
            `SELECT ${PAYMENT_REQUEST_COLUMNS} FROM payment_requests ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
          )
          .bind(...scopeBinds, params.limit, params.offset)
          .all<Record<string, unknown>>(),
        db
          .prepare(`SELECT COUNT(*)::int AS total FROM payment_requests ${where}`)
          .bind(...scopeBinds)
          .first<{ total: number }>(),
      ]);

      if (!countRow) {
        throw internalError("payment_requests COUNT returned no row");
      }
      return {
        rows: rowsResult.results.map(mapListedPaymentRequestRow),
        total: countRow.total,
      };
    },

    async hasHotPaymentRequests({ environment, custodyWalletId }) {
      const row = await db
        .prepare(
          `SELECT 1 AS present FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND pr.status = 'awaiting_payment'
              AND pr.custody_wallet_id IS NOT NULL
              AND pr.sponsored_tx_last_valid_block_height IS NOT NULL
              AND ${liveExpirySql("pr.")}
              AND (?::text IS NULL OR pr.custody_wallet_id = ?::text)
            LIMIT 1`
        )
        .bind(environment, custodyWalletId ?? null, custodyWalletId ?? null)
        .first<{ present: number }>();
      return row !== null;
    },

    async listHotPaymentRequests({ environment, minLastValidBlockHeight, limit, custodyWalletId }) {
      const result = await db
        .prepare(
          `SELECT ${QUALIFIED_PAYMENT_REQUEST_COLUMNS} FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND pr.status = 'awaiting_payment'
              AND pr.custody_wallet_id IS NOT NULL
              AND pr.sponsored_tx_last_valid_block_height >= ?
              AND ${liveExpirySql("pr.")}
              AND (?::text IS NULL OR pr.custody_wallet_id = ?::text)
            ORDER BY ${CHECK_ORDER}
            LIMIT ?`
        )
        .bind(
          environment,
          minLastValidBlockHeight.toString(),
          custodyWalletId ?? null,
          custodyWalletId ?? null,
          limit
        )
        .all<Record<string, unknown>>();
      return result.results.map(mapPaymentRequestRow);
    },

    async listPaymentRequestsDueForCheck({
      environment,
      recentCheckedBefore,
      agedCheckedBefore,
      agedCreatedBefore,
      limit,
    }) {
      const ageCutoff = normalizeStoredTimestamp(agedCreatedBefore);
      const recentCheckCutoff = normalizeStoredTimestamp(recentCheckedBefore);
      const agedCheckCutoff = normalizeStoredTimestamp(agedCheckedBefore);
      const result = await db
        .prepare(
          awaitingCheckBatchSql({
            scope: `FROM payment_requests pr
              JOIN projects p ON p.id = pr.project_id
              WHERE p.environment = ?
                AND pr.status = 'awaiting_payment'
                AND pr.custody_wallet_id IS NOT NULL
                AND ${liveExpirySql("pr.")}`,
            canonicalDue: `(
              pr.last_checked_at IS NULL
              OR (pr.created_at >= ? AND pr.last_checked_at < ?)
              OR (pr.created_at < ? AND pr.last_checked_at < ?)
            )`,
            legacyDue: `(${LAST_CHECKED_INSTANT} >= CASE
              WHEN ${CREATED_INSTANT} >= ?::timestamptz THEN ?::timestamptz
              ELSE ?::timestamptz
            END) IS NOT TRUE`,
            canonicalOrder: CANONICAL_CHECK_ORDER,
            instantOrder: CHECK_ORDER,
          })
        )
        .bind(
          environment,
          ageCutoff,
          recentCheckCutoff,
          ageCutoff,
          agedCheckCutoff,
          limit,
          environment,
          ageCutoff,
          recentCheckCutoff,
          agedCheckCutoff,
          limit,
          limit
        )
        .all<Record<string, unknown>>();
      return result.results.map(mapPaymentRequestRow);
    },

    async hasLapsedPaymentRequests({ environment, checkedBefore }) {
      const cutoff = normalizeStoredTimestamp(checkedBefore);
      const row = await db
        .prepare(
          `SELECT 1 AS present
            WHERE EXISTS (
              SELECT 1 ${LAPSED_SCOPE} AND NOT ${HAS_LEGACY_CLOCKS} AND ${CANONICAL_CHECK_DUE}
            ) OR EXISTS (
              SELECT 1 ${LAPSED_SCOPE} AND ${HAS_LEGACY_CLOCKS} AND ${CHECK_DUE}
            )`
        )
        .bind(environment, cutoff, environment, cutoff)
        .first<{ present: number }>();
      return row !== null;
    },

    async listLapsedPaymentRequests({
      environment,
      checkedBefore,
      liveClaimMinLastValidBlockHeight,
      limit,
    }) {
      const cutoff = normalizeStoredTimestamp(checkedBefore);
      const liveClaimFloor = liveClaimMinLastValidBlockHeight.toString();
      const result = await db
        .prepare(
          awaitingCheckBatchSql({
            scope: `${LAPSED_SCOPE} AND (
              pr.sponsored_tx_last_valid_block_height IS NULL
              OR pr.sponsored_tx_last_valid_block_height < ?
            )`,
            canonicalDue: CANONICAL_CHECK_DUE,
            legacyDue: CHECK_DUE,
            canonicalOrder: "pr.last_checked_at ASC NULLS FIRST, expiry_instant ASC, pr.id ASC",
            instantOrder: LAPSED_CHECK_ORDER,
            columns: `${QUALIFIED_PAYMENT_REQUEST_COLUMNS}, ${QUALIFIED_EXPIRY} AS expiry_instant`,
          })
        )
        .bind(
          environment,
          liveClaimFloor,
          cutoff,
          limit,
          environment,
          liveClaimFloor,
          cutoff,
          limit,
          limit
        )
        .all<Record<string, unknown>>();
      return result.results.map(mapPaymentRequestRow);
    },

    async listClosedPaymentRequestsForLateCheck({
      environment,
      closedSince,
      checkedBefore,
      limit,
    }) {
      const result = await db
        .prepare(
          `SELECT ${QUALIFIED_PAYMENT_REQUEST_COLUMNS} FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND ${LATE_WATCH_WINDOW}
              AND pr.custody_wallet_id IS NOT NULL
              AND ${CHECK_DUE}
            ORDER BY ${LAST_CHECKED_INSTANT} ASC NULLS FIRST,
                     CASE WHEN pr.status = 'canceled' THEN ${CANCELED_INSTANT} ELSE ${QUALIFIED_EXPIRY} END ASC,
                     pr.id ASC
            LIMIT ?`
        )
        .bind(environment, ...lateWatchBounds(closedSince), checkedBefore, limit)
        .all<Record<string, unknown>>();
      // Canceled requests use canceled_at for late settlement, independent of expiry.
      return result.results.map(mapListedPaymentRequestRow);
    },

    async markPaymentRequestsChecked(checks) {
      if (checks.length === 0) {
        return;
      }
      await db
        .prepare(
          `UPDATE payment_requests AS pr
              SET last_checked_at = sdp_iso_now(),
                  last_verified_at = CASE WHEN c.kind = 'read' THEN sdp_iso_now() ELSE pr.last_verified_at END,
                  settlement_blocked_reason = CASE c.kind
                    WHEN 'blocked' THEN c.reason
                    WHEN 'skipped' THEN pr.settlement_blocked_reason
                    ELSE NULL
                  END
             FROM jsonb_to_recordset(?::jsonb) AS c(id text, kind text, reason text)
            WHERE pr.id = c.id`
        )
        .bind(
          JSON.stringify(
            checks.map((check) => ({
              id: check.id,
              kind: check.outcome.kind,
              reason: check.outcome.kind === "blocked" ? check.outcome.reason : null,
            }))
          )
        )
        .run();
    },

    async markExpiredPaymentRequestPaid(input: MarkClosedPaymentRequestPaidInput) {
      return markClosedPaymentRequestPaid(db, input, "expired");
    },

    async markCanceledPaymentRequestPaid(input: MarkClosedPaymentRequestPaidInput) {
      return markClosedPaymentRequestPaid(db, input, "canceled");
    },

    async advanceSignatureScan(input: AdvanceSignatureScanInput) {
      const changed = await db
        .prepare(
          `UPDATE payment_requests
             SET signature_scan_cursor = ?,
                 signature_scan_before = ?,
                 signature_scan_progress = ?,
                 signature_scan_cycle_had_retry = ?,
                 signature_scan_stuck_signature = ?,
                 signature_scan_stuck_since = ?
           WHERE id = ?
             AND organization_id = ?
             AND project_id = ?
             AND signature_scan_cursor IS NOT DISTINCT FROM ?
             AND signature_scan_before IS NOT DISTINCT FROM ?
             AND signature_scan_progress IS NOT DISTINCT FROM ?
             AND signature_scan_cycle_had_retry IS NOT DISTINCT FROM ?
             AND signature_scan_stuck_signature IS NOT DISTINCT FROM ?
             AND signature_scan_stuck_since IS NOT DISTINCT FROM ?`
        )
        .bind(
          input.to.cursor,
          input.to.before,
          input.to.progress,
          input.to.cycleHadRetry,
          input.to.stuckSignature,
          input.to.stuckSince,
          input.requestId,
          input.organizationId,
          input.projectId,
          input.from.cursor,
          input.from.before,
          input.from.progress,
          input.from.cycleHadRetry,
          input.from.stuckSignature,
          input.from.stuckSince
        )
        .run();
      return changed > 0;
    },

    async countStaleAwaitingPaymentRequests({ environment, checkedBefore }) {
      const row = await db
        .prepare(
          `SELECT COUNT(*)::int AS stale FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND pr.status = 'awaiting_payment'
              AND pr.custody_wallet_id IS NOT NULL
              AND ${liveExpirySql("pr.")}
              AND pr.settlement_blocked_reason IS NULL
              AND COALESCE(${LAST_VERIFIED_INSTANT}, ${CREATED_INSTANT}) < ?::timestamptz`
        )
        .bind(environment, checkedBefore)
        .first<{ stale: number }>();
      if (!row) {
        throw internalError("payment_requests stale COUNT returned no row");
      }
      return row.stale;
    },

    async countStaleLapsedPaymentRequests({ environment, checkedBefore }) {
      const row = await db
        .prepare(
          `SELECT COUNT(*)::int AS stale FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND pr.status = 'awaiting_payment'
              AND pr.custody_wallet_id IS NOT NULL
              AND ${LAPSED_PAYMENT_REQUEST_EXPIRY}
              AND COALESCE(${LAST_VERIFIED_INSTANT}, ${QUALIFIED_EXPIRY}) < ?::timestamptz`
        )
        .bind(environment, checkedBefore)
        .first<{ stale: number }>();
      if (!row) {
        throw internalError("payment_requests lapsed stale COUNT returned no row");
      }
      return row.stale;
    },

    async countStaleLateWatchPaymentRequests({ environment, closedSince, checkedBefore }) {
      const row = await db
        .prepare(
          `SELECT COUNT(*)::int AS stale FROM payment_requests pr
             JOIN projects p ON p.id = pr.project_id
            WHERE p.environment = ?
              AND ${LATE_WATCH_WINDOW}
              AND pr.custody_wallet_id IS NOT NULL
              AND pr.settlement_blocked_reason IS NULL
              AND COALESCE(${LAST_VERIFIED_INSTANT}, sdp_try_parse_timestamp(pr.updated_at)) < ?::timestamptz`
        )
        .bind(environment, ...lateWatchBounds(closedSince), checkedBefore)
        .first<{ stale: number }>();
      if (!row) {
        throw internalError("payment_requests late-watch stale COUNT returned no row");
      }
      return row.stale;
    },
  };
}
