// Historical 0268 replay only. The deployed job has retired this command.
import { z } from "zod";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { TIMESTAMP_WIRE_RANGE_SQL } from "@/db/postgres-utils";

const BATCH_SIZE = 500;
const MAX_BATCHES = 50;
const WRITE_BUDGET_MS = 60_000;

const countSchema = z.number().int().nonnegative();
const statusSchema = z.strictObject({
  pending: countSchema,
  mismatched: countSchema,
});

/** Aggregate expiry maintenance counts safe for the public job log. */
const paymentRequestExpiryOutcomeSchema = statusSchema.extend({
  operation: z.enum(["check", "backfill"]),
  updated: countSchema,
});

type PaymentRequestExpiryOutcome = z.infer<typeof paymentRequestExpiryOutcomeSchema>;
const databaseErrorSchema = z.object({ code: z.string() });

async function readStatus(db: DatabaseClient) {
  return statusSchema.parse(
    await db.queryOne(`SELECT
      (count(*) FILTER (
        WHERE expires_at_ts IS NULL AND ${TIMESTAMP_WIRE_RANGE_SQL} @> parsed
      ))::int AS pending,
      (count(*) FILTER (
        WHERE (expires_at_ts IS NOT NULL AND expires_at_ts IS DISTINCT FROM parsed)
           OR NOT (${TIMESTAMP_WIRE_RANGE_SQL} @> parsed)
      ))::int AS mismatched
      FROM payment_requests
      CROSS JOIN LATERAL (SELECT sdp_parse_timestamp(expires_at) AS parsed OFFSET 0) AS expiry`)
  );
}

/** Locks only the next missing expiries. A later run picks up any locked rows. */
function backfillBatch(db: DatabaseClient): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute("SET LOCAL lock_timeout = '500ms'");
    await tx.execute("SET LOCAL statement_timeout = '5s'");
    return tx.execute(
      `WITH batch AS (
         SELECT id
         FROM payment_requests
         WHERE expires_at IS NOT NULL AND expires_at_ts IS NULL
         ORDER BY id
         LIMIT ? FOR UPDATE SKIP LOCKED
       )
       UPDATE payment_requests AS pr
       SET expires_at_ts = sdp_parse_timestamp(pr.expires_at)
       FROM batch
       WHERE pr.id = batch.id`,
      [BATCH_SIZE]
    );
  });
}

/**
 * Preflights legacy expiries, then fills missing typed values in committed batches.
 * Returns only counts safe for the backoffice workflow's public log.
 */
export async function runPaymentRequestExpiryBackfill(
  db: DatabaseClient,
  operation: PaymentRequestExpiryOutcome["operation"]
): Promise<PaymentRequestExpiryOutcome> {
  if (currentDatabaseIdentity()?.kind !== "system") {
    throw new Error("Payment Request expiry maintenance requires a system database identity");
  }

  try {
    const before = await readStatus(db);
    let updated = 0;
    if (operation === "check" || before.pending === 0 || before.mismatched !== 0) {
      return { operation, updated, ...before };
    }

    const deadline = performance.now() + WRITE_BUDGET_MS;
    for (let batch = 0; batch < MAX_BATCHES && performance.now() < deadline; batch++) {
      const count = await backfillBatch(db);
      updated += count;
      if (count < BATCH_SIZE) break;
    }

    // SKIP LOCKED may return zero while an earlier transaction still owns a row.
    return { operation, updated, ...(await readStatus(db)) };
  } catch (error) {
    // PostgreSQL format errors can contain the malformed value. Never log it.
    const code = databaseErrorSchema.safeParse(error).data?.code;
    if (code === "22007" || code === "22008" || code === "22009") {
      throw new Error("Payment Request expiry maintenance found a malformed legacy timestamp");
    }
    if (code === "42703") {
      throw new Error(
        "Apply the typed Payment Request expiry migration before running maintenance"
      );
    }
    throw new Error("Payment Request expiry maintenance failed. Committed batches can be retried.");
  }
}
