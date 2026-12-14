import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { closeDatabasePools, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { TIMESTAMP_MIRRORS } from "@/db/timestamp-mirrors";
import { applyPostgresMigration } from "@/scripts/lib/run-postgres-migrations.mjs";
import { runTimestampMaintenance } from "@/services/timestamp-backfill";
import { adminDatabaseUrl, env } from "@/test/helpers/env";
import { MIGRATIONS_DIR, openDatabaseBefore } from "@/test/helpers/migration-db";

it("covers every mutable legacy clock exactly once", () => {
  const separate = new Set([
    "payment_requests.expires_at", // migrated independently in 0268
    "audit_logs.created_at", // sealed ledger bytes
    "sponsorship_budget_policy_revisions.created_at", // append-only history
    "schema_migrations.applied_at", // migration runner
  ]);
  const inventory = readFileSync(new URL("./legacy-timestamp-columns.txt", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .filter((line) => !line.startsWith("#") && !separate.has(line));
  expect(
    TIMESTAMP_MIRRORS.flatMap(({ table, columns }) =>
      columns.map((col) => `${table}.${col}`)
    ).sort()
  ).toEqual(inventory.sort());
});

it("checks each deployed key, column and trigger against mixed legacy writes", async () => {
  const client = new Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('TimeZone', $1, true)", [
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ]);
    for (const { table, columns, primaryKey } of TIMESTAMP_MIRRORS) {
      const { rows } = await client.query<{ key: string[]; typed: string[]; trigger: string }>(
        `SELECT ARRAY(
           SELECT a.attname::text FROM pg_index i
           CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num, ord)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num
           WHERE i.indisprimary AND i.indrelid = t.tgrelid ORDER BY k.ord
         ) AS key, ARRAY(
           SELECT a.attname::text FROM pg_attribute a
            WHERE a.attrelid = t.tgrelid AND a.atttypid = 'timestamptz'::regtype
              AND NOT a.attnotnull AND NOT a.atthasdef
         ) AS typed, pg_get_triggerdef(t.oid) AS trigger
         FROM pg_trigger t WHERE t.tgrelid = $1::regclass
          AND t.tgname = 'zz_mirror_timestamps' AND t.tgenabled = 'O'`,
        [`public.${table}`]
      );
      const deployed = rows[0];
      if (!deployed) throw new Error(`Missing timestamp trigger for ${table}`);
      expect(deployed.key, table).toEqual(primaryKey);
      expect(deployed.typed, table).toEqual(expect.arrayContaining(columns.map((c) => `${c}_ts`)));

      // Replay the real trigger on the clock fields alone. Seed a legacy row
      // before attaching it to exercise the exact no-op used by the backfill.
      const fields = columns.map((c) => `${c} text, ${c}_ts timestamptz`);
      await client.query(`CREATE TEMP TABLE probe (${fields.join(", ")}) ON COMMIT DROP`);
      const insert = `INSERT INTO probe (${columns.join(", ")})
                      VALUES (${columns.map(() => "$1").join(", ")})`;
      await client.query(insert, ["2026-03-08 02:30:00"]);
      const trigger = deployed.trigger.replace(` ON public.${table} `, " ON pg_temp.probe ");
      expect(trigger, table).not.toBe(deployed.trigger);
      await client.query(trigger);
      const first = columns[0];
      await client.query(`UPDATE probe SET ${first}_ts = ${first}_ts`);
      await client.query(insert, ["2026-03-08T08:15:00.000999+05:45"]);
      const read = columns.map((c) => `sdp_format_timestamp(${c}_ts) AS ${c}`);
      const expected = Object.fromEntries(columns.map((c) => [c, "2026-03-08T02:30:00.000Z"]));
      const readRows = async () =>
        (await client.query(`SELECT ${read.join(", ")} FROM probe`)).rows;
      expect(await readRows(), table).toEqual([expected, expected]);
      for (const column of columns) {
        await client.query(`UPDATE probe SET ${column} = '2026-11-01T01:30:00.123999-07:00'`);
        expected[column] = "2026-11-01T08:30:00.123Z";
        expect(await readRows(), `${table}.${column}`).toEqual([expected, expected]);
      }
      await client.query(`UPDATE probe SET ${first}_ts = 'infinity'`);
      expect(await readRows(), table).toEqual([expected, expected]);
      for (const value of ["unreadable", null]) {
        await client.query(`UPDATE probe SET ${first} = $1`, [value]);
        const values = await client.query(
          `SELECT ${first} AS raw, ${first}_ts AS typed FROM probe`
        );
        expect(values.rows, table).toEqual(Array(2).fill({ raw: value, typed: null }));
      }
      await client.query("DROP TABLE pg_temp.probe");
    }
  } finally {
    await client.end();
  }
}, 30_000);

// Hold the last table in each module busy. A migration must release its
// earlier locks, leave no partial migration and succeed on a fresh attempt.
async function applyWithContention(client: Client, blocker: Client, migrationFile: string) {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
  const tables = Array.from(sql.matchAll(/^ALTER TABLE (\w+)/gm), (match) => match[1]);
  const locks = /LOCK TABLE\s+([a-z_,\s]+)IN ACCESS EXCLUSIVE MODE NOWAIT/.exec(sql);
  expect(locks?.[1]?.trim().split(/,\s*/), migrationFile).toEqual(tables);
  const last = tables.at(-1);
  if (!last) throw new Error(`Missing tables in ${migrationFile}`);
  const options = { client, migrationFile, sql, lockRetryDelaysMs: [] };
  await blocker.query("BEGIN");
  try {
    await blocker.query(`LOCK TABLE ${last} IN ACCESS SHARE MODE`);
    await expect(applyPostgresMigration(options)).rejects.toMatchObject({ code: "55P03" });
    await blocker.query(`LOCK TABLE ${tables[0]} IN ACCESS SHARE MODE NOWAIT`);
    const result = await client.query("SELECT version FROM schema_migrations WHERE version = $1", [
      migrationFile,
    ]);
    expect(result.rows).toEqual([]);
  } finally {
    await blocker.query("ROLLBACK");
  }
  await applyPostgresMigration(options);
}

it("retries each module atomically and checks every table as the runtime role", async () => {
  const modules = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith("_timestamp_mirrors.sql"))
    .sort();
  const firstModule = modules[0];
  if (!firstModule) throw new Error("Missing timestamp migrations");
  const client = await openDatabaseBefore(firstModule);
  try {
    const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
    if (!rows[0] || !env.DATABASE_URL) throw new Error("Missing mirror test database");
    const url = new URL(env.DATABASE_URL);
    url.pathname = `/${rows[0].name}`;
    const adminUrl = new URL(adminDatabaseUrl);
    adminUrl.pathname = url.pathname;
    const blocker = new Client({ connectionString: adminUrl.toString() });
    await blocker.connect();
    try {
      for (const file of modules) await applyWithContention(client, blocker, file);
    } finally {
      await blocker.end();
    }
    const db = getDb({ ...env, DATABASE_URL: url.toString() });
    await runWithSystemDatabaseIdentity("test:timestamp-mirrors", async () => {
      for (const { table } of TIMESTAMP_MIRRORS) {
        const outcome = await runTimestampMaintenance(db, { operation: "timestamp-check", table });
        expect(outcome.mismatched, table).toBe(0);
        if (table === "admin_alert_cursors") {
          // 0203 seeds system-only cursors before their native column exists.
          const source =
            "SELECT source, position, updated_at FROM admin_alert_cursors ORDER BY source";
          const before = await client.query(source);
          expect(outcome.pending).toBeGreaterThan(0);
          expect(outcome.pending).toBe(before.rows.length);
          const command = { operation: "timestamp-backfill", table } as const;
          expect(await runTimestampMaintenance(db, command)).toMatchObject({
            pending: 0,
            mismatched: 0,
            updated: outcome.pending,
          });
          expect(await runTimestampMaintenance(db, command)).toMatchObject({ updated: 0 });
          expect((await client.query(source)).rows).toEqual(before.rows);
        }
      }
    });
  } finally {
    await Promise.all([client.end(), closeDatabasePools()]);
  }
}, 60_000);
