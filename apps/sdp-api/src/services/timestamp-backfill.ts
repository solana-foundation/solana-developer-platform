import { z } from "zod";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { TIMESTAMP_MIRRORS } from "@/db/timestamp-mirrors";

const BATCH_SIZE = 500;
const MAX_BATCHES = 50;
const WRITE_BUDGET_MS = 60_000;

type Mirror = (typeof TIMESTAMP_MIRRORS)[number];
const count = z.number().int().nonnegative();
const statusSchema = z.strictObject({ pending: count, mismatched: count });
const batchSchema = z.strictObject({
  selected: count,
  updated: count,
  verified: z.boolean(),
  cursor: z.array(z.string()).nullable(),
});

/** Only tables from the deployed migration registry may be maintained. */
export const timestampMaintenanceCommandSchema = z.strictObject({
  operation: z.enum(["timestamp-check", "timestamp-backfill"]),
  table: z.string().refine((name) => TIMESTAMP_MIRRORS.some((target) => target.table === name)),
});

/** Public output excludes keys, timestamps and row contents. Counts are per row. */
export const timestampMaintenanceOutcomeSchema = timestampMaintenanceCommandSchema.extend({
  ...statusSchema.shape,
  updated: count,
});

function pendingSql({ columns }: Mirror) {
  return columns
    .map((column) => `(src.${column} IS NOT NULL AND src.${column}_ts IS NULL)`)
    .join(" OR ");
}

// Migration 0267 represents ISO year 0000 as 0001 BC. Applying an offset
// can move a valid wall time outside the four-digit UTC year range.
function inRangeSql(value: string) {
  return `(${value} >= TIMESTAMPTZ '0001-01-01 00:00:00+00 BC'
       AND ${value} < TIMESTAMPTZ '10000-01-01 00:00:00+00')`;
}

async function readStatus(db: DatabaseClient, target: Mirror) {
  // Parse each text value once. A missing mirror is pending only when its
  // source is readable and within the supported UTC range.
  const parsed = target.columns.map(
    (column) => `sdp_try_parse_timestamp(src.${column}) AS ${column}`
  );
  const invalid = target.columns.map(
    (column) =>
      `(src.${column} IS NOT NULL
       AND ${inRangeSql(`parsed.${column}`)} IS NOT TRUE)
     OR (src.${column}_ts IS NOT NULL AND src.${column}_ts IS DISTINCT FROM parsed.${column})`
  );

  return db.transaction(async (tx) => {
    await tx.execute("SET LOCAL lock_timeout = '500ms'");
    await tx.execute("SET LOCAL statement_timeout = '2min'");
    return statusSchema.parse(
      await tx.queryOne(
        `SELECT count(*) FILTER (WHERE pending AND NOT mismatched) AS pending,
              count(*) FILTER (WHERE mismatched) AS mismatched
         FROM (
           SELECT (${pendingSql(target)}) AS pending, (${invalid.join(" OR ")}) AS mismatched
             FROM public.${target.table} AS src
             CROSS JOIN LATERAL (SELECT ${parsed.join(", ")} OFFSET 0) AS parsed
         ) AS inventory`
      )
    );
  });
}

async function backfillBatch(db: DatabaseClient, target: Mirror, cursor: readonly string[] | null) {
  const keys = target.primaryKey.map((key) => `src.${key}`);
  const after =
    cursor === null ? "" : `AND (${keys.join(", ")}) > (${keys.map(() => "?").join(", ")})`;
  const join = target.primaryKey.map((key) => `src.${key} = batch.${key}`).join(" AND ");
  const descending = target.primaryKey.map((key) => `${key} DESC`).join(", ");
  const lastKey = target.primaryKey.map((key) => `${key}::text`).join(", ");
  const mirrors = target.columns.map((column) => `'${column}_ts'`).join(", ");
  const original = `to_jsonb(src) - ARRAY[${mirrors}]::text[]`;
  // The last BEFORE trigger fills all mirrors. Give existing immutability
  // guards an unchanged row and require the trigger to do the actual work.
  const firstMirror = `${target.columns[0]}_ts`;
  const compatible = target.columns.map(
    (column) =>
      `(src.${column}_ts IS NULL OR src.${column}_ts IS NOT DISTINCT FROM sdp_parse_timestamp(src.${column}))`
  );
  const matches = target.columns.map(
    (column) =>
      `(src.${column}_ts IS NOT DISTINCT FROM sdp_parse_timestamp(src.${column})
      AND (src.${column}_ts IS NULL OR ${inRangeSql(`src.${column}_ts`)}))`
  );

  return db.transaction(async (tx) => {
    await tx.execute("SET LOCAL lock_timeout = '500ms'");
    await tx.execute("SET LOCAL statement_timeout = '5s'");
    // Compare the returned row inside this transaction. Refuse AFTER UPDATE
    // hooks because RETURNING cannot see changes they make to the row.
    const batch = batchSchema.parse(
      await tx.queryOne(
        `WITH batch AS MATERIALIZED (
         SELECT ${keys.join(", ")}, ${original} AS original_fields,
                (${compatible.join(" AND ")}) AS compatible
           FROM public.${target.table} AS src
          WHERE (${pendingSql(target)}) ${after}
          ORDER BY ${keys.join(", ")}
          LIMIT ? FOR UPDATE SKIP LOCKED
       ), patched AS (
         UPDATE public.${target.table} AS src
            SET ${firstMirror} = src.${firstMirror}
           FROM batch
          WHERE ${join}
          RETURNING ${keys.join(", ")},
            (batch.compatible AND ${original} = batch.original_fields AND ${matches.join(" AND ")}) AS verified
       )
       SELECT (SELECT count(*) FROM batch) AS selected,
              count(*) AS updated,
              COALESCE(bool_and(verified IS TRUE), true) AND NOT EXISTS (
                SELECT FROM information_schema.triggers
                WHERE event_object_schema = 'public' AND event_object_table = '${target.table}'
                  AND event_manipulation = 'UPDATE' AND action_timing = 'AFTER'
              ) AS verified,
              (SELECT ARRAY[${lastKey}] FROM patched ORDER BY ${descending} LIMIT 1) AS cursor
         FROM patched`,
        [...(cursor ?? []), BATCH_SIZE]
      )
    );
    if (batch.updated !== batch.selected || !batch.verified) {
      throw new Error("Timestamp mirror verification failed");
    }
    return batch;
  });
}

/**
 * Check one allowlisted table or fill only its missing timestamps. Each
 * committed batch is resumable. A new run can reach previously locked rows.
 */
export async function runTimestampMaintenance(
  db: DatabaseClient,
  command: z.infer<typeof timestampMaintenanceCommandSchema>
): Promise<z.infer<typeof timestampMaintenanceOutcomeSchema>> {
  if (currentDatabaseIdentity()?.kind !== "system") {
    throw new Error("Timestamp maintenance requires a system database identity");
  }
  const target = TIMESTAMP_MIRRORS.find((entry) => entry.table === command.table);
  if (!target) throw new Error("Unsupported timestamp maintenance table");

  try {
    const before = await readStatus(db, target);
    let updated = 0;
    if (
      command.operation !== "timestamp-backfill" ||
      before.pending === 0 ||
      before.mismatched !== 0
    ) {
      return { ...command, updated, ...before };
    }

    const deadline = performance.now() + WRITE_BUDGET_MS;
    let cursor: string[] | null = null;
    for (let batch = 0; batch < MAX_BATCHES && performance.now() < deadline; batch++) {
      const result = await backfillBatch(db, target, cursor);
      updated += result.updated;
      if (result.selected < BATCH_SIZE || updated >= before.pending) break;
      cursor = result.cursor;
    }
    // A skipped row may be anywhere behind the cursor.
    return { ...command, updated, ...(await readStatus(db, target)) };
  } catch {
    // PostgreSQL diagnostics can carry row data into the public job log.
    throw new Error("Timestamp maintenance failed. Committed batches can be retried.");
  }
}
