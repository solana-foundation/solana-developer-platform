import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { env } from "@/test/helpers/env";

const legacyTextColumns = readFileSync(
  new URL("./legacy-timestamp-columns.txt", import.meta.url),
  "utf8"
)
  .trim()
  .split("\n")
  .filter((line) => !line.startsWith("#"));

// These fields preserve Unix seconds in the representation the adapter uses.
const protocolSecondTypes = {
  "dvp_leg_transfers.block_time": "text",
  "dvp_trades.earliest_settlement_timestamp": "text",
  "dvp_trades.expiry_timestamp": "text",
  "dvp_trades.observed_cluster_timestamp": "text",
  "earn_vault_withdrawal_requests.creation_timestamp": "numeric",
  "earn_vault_withdrawal_requests.deadline_timestamp": "numeric",
  "earn_vault_withdrawal_requests.maturity_timestamp": "numeric",
  "earn_wallet_withdrawal_request_transactions.deadline_timestamp": "numeric",
  "earn_wallet_withdrawal_request_transactions.maturity_timestamp": "numeric",
  "payment_subscription_plans.program_plan_created_at": "text",
  "private_channel_settlement_observations.block_time": "bigint",
};

describe("Postgres timestamp column coverage", () => {
  it("uses timestamptz for new application instants", async () => {
    const rows = await env.db.queryMany<{ column_path: string; column_type: string }>(
      `SELECT c.relname || '.' || a.attname AS column_path,
              format_type(a.atttypid, a.atttypmod) AS column_type
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
          AND a.atttypid <> 'timestamptz'::regtype
          AND NOT (a.atttypid = 'date'::regtype AND a.attname ~ '_date$')
          AND (
            a.atttypid IN ('timestamp'::regtype, 'date'::regtype)
            OR a.attname ~ '(^|_)(at|time|timestamp|instant|epoch)(_(ms|seconds))?$'
            OR a.attname ~ '(_date|deadline|_until|_window_end|_window_start|_period_start|_period_end|(^|_)since)$'
            OR a.attname IN ('close_resolution_after', 'reuse_not_before')
            OR pg_get_expr(d.adbin, d.adrelid) ~ 'sdp_(iso|datetime)_now[(]'
          )`
    );

    expect(Object.fromEntries(rows.map((row) => [row.column_path, row.column_type]))).toEqual({
      ...Object.fromEntries(legacyTextColumns.map((column) => [column, "text"])),
      ...protocolSecondTypes,
    });
  });
});
