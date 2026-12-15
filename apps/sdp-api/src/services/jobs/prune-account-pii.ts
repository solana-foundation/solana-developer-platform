import { ADMIN_ALERT_UNSENT_STATUSES } from "@sdp/types/admin-alerts";
import { z } from "zod";
import { getDb } from "@/db/client";
import { appendStoredTimestampRange } from "@/db/postgres-utils";
import { getLogger } from "@/runtime/logger";
import {
  ACCOUNT_PII_RETENTION_DAYS,
  ACCOUNT_PII_RETENTION_ENFORCED,
} from "@/services/data-retention-policy";
import type { Env } from "@/types/env";

/** Admin alert deliveries not yet sent, which a scrub suppresses. */
const UNSENT_ALERT_STATUSES_SQL = ADMIN_ALERT_UNSENT_STATUSES.map((status) => `'${status}'`).join(
  ", "
);
const DAY_MS = 86_400_000;
/** Rows scrubbed per transaction, and transactions per run: a run touches at most their product. */
export interface RetentionLimits {
  batchSize: number;
  maxBatches: number;
}
const RETENTION_LIMITS: RetentionLimits = { batchSize: 1000, maxBatches: 20 };
const countsSchema = z.object({
  invitations: z.number(),
  alerts: z.number(),
  deliveries: z.number(),
});

/** Report proposed retention candidates; enforce only after policy approval. */
export async function pruneAccountPii(
  env: Env,
  now: Date = new Date(),
  { batchSize, maxBatches }: RetentionLimits = RETENTION_LIMITS
) {
  const db = getDb(env);
  const maxRows = batchSize * maxBatches;
  const cutoff = new Date(now.getTime() - ACCOUNT_PII_RETENTION_DAYS * DAY_MS).toISOString();
  const expiryClauses: string[] = [];
  const expiryValues: unknown[] = [];
  const createdClauses: string[] = [];
  const createdValues: unknown[] = [];
  appendStoredTimestampRange(
    "expires_at",
    { from: undefined, to: cutoff },
    expiryClauses,
    expiryValues
  );
  appendStoredTimestampRange(
    "created_at",
    { from: undefined, to: cutoff },
    createdClauses,
    createdValues
  );
  // Every recorded clock must prove age. A NULL acceptance means no
  // acceptance was recorded, while an unreadable one holds the invitation.
  const invitationEligible = `pii_pseudonymized_at IS NULL
    AND email NOT LIKE '%@users.invalid'
    AND ${expiryClauses.join(" AND ")}
    AND sdp_try_parse_timestamp(created_at) <= ?::timestamptz
    AND (accepted_at IS NULL OR sdp_try_parse_timestamp(accepted_at) <= ?::timestamptz)`;
  const invitationValues = [...expiryValues, cutoff, cutoff];
  const alertEligible = `${createdClauses.join(" AND ")}
    AND (details->>'actor' IS NOT NULL OR details->>'subject' IS NOT NULL)`;
  const deliveryEligible = `${createdClauses.join(" AND ")} AND email NOT LIKE '%@deleted.invalid'`;
  if (!ACCOUNT_PII_RETENTION_ENFORCED) {
    const counts = countsSchema.parse(
      await db.queryOne(
        `SELECT
         (SELECT COUNT(*)::int FROM (
           SELECT 1 FROM invitations WHERE ${invitationEligible}
           LIMIT ?
         ) candidates) AS invitations,
         (SELECT COUNT(*)::int FROM (
           SELECT 1 FROM admin_alerts WHERE ${alertEligible}
           LIMIT ?
         ) candidates) AS alerts,
         (SELECT COUNT(*)::int FROM (
           SELECT 1 FROM admin_alert_deliveries WHERE ${deliveryEligible}
           LIMIT ?
         ) candidates) AS deliveries`,
        [
          ...invitationValues,
          maxRows,
          ...createdValues,
          maxRows,
          ...createdValues,
          maxRows,
        ]
      )
    );
    const capped = Object.values(counts).some((count) => count === maxRows);
    getLogger().info(
      { event: "sdp_account_pii_pruned", mode: "dry-run", ...counts, capped },
      "proposed account PII retention candidates"
    );
    return { ...counts, mode: "dry-run", capped };
  }

  const counts = {
    invitations: 0,
    alerts: 0,
    deliveries: 0,
    mode: "enforce",
    capped: false,
  };
  for (let batch = 0; batch < maxBatches; batch++) {
    const changed = await db.transaction(async (tx) => {
      const invitations = await tx.execute(
        `UPDATE invitations SET
           email = encode(sha256(convert_to(id, 'UTF8')), 'hex') || '@deleted.invalid',
           status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END,
           pii_pseudonymized_at = sdp_iso_now()
         WHERE id IN (
           SELECT id FROM invitations WHERE ${invitationEligible}
           ORDER BY sdp_try_parse_timestamp(expires_at), id LIMIT ? FOR UPDATE SKIP LOCKED
         )`,
        [...invitationValues, batchSize]
      );
      const alerts = await tx.execute(
        `UPDATE admin_alerts SET details = details || '{"actor":null,"subject":null}'::jsonb
          WHERE id IN (
            SELECT id FROM admin_alerts WHERE ${alertEligible}
            ORDER BY sdp_try_parse_timestamp(created_at), id LIMIT ? FOR UPDATE SKIP LOCKED
          )`,
        [...createdValues, batchSize]
      );
      const deliveries = await tx.execute(
        `UPDATE admin_alert_deliveries SET
           email = encode(sha256(convert_to(user_id, 'UTF8')), 'hex') || '@deleted.invalid',
           status = CASE WHEN status IN (${UNSENT_ALERT_STATUSES_SQL}) THEN 'suppressed' ELSE status END,
           claim_id = NULL, claimed_until = NULL, last_error = NULL, updated_at = sdp_iso_now()
         WHERE (alert_id, user_id) IN (
           SELECT alert_id, user_id FROM admin_alert_deliveries
            WHERE ${deliveryEligible}
            ORDER BY sdp_try_parse_timestamp(created_at), alert_id, user_id
            LIMIT ? FOR UPDATE SKIP LOCKED
         )`,
        [...createdValues, batchSize]
      );
      return { invitations, alerts, deliveries };
    });
    for (const key of ["invitations", "alerts", "deliveries"] as const) {
      counts[key] += changed[key];
    }
    counts.capped = Object.values(changed).some((count) => count === batchSize);
    if (!counts.capped) break;
  }
  getLogger().info(
    { event: "sdp_account_pii_pruned", ...counts },
    "account PII retention completed"
  );
  return counts;
}
