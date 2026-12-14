import { Client } from "pg";
import { expect, it } from "vitest";
import { adminDatabaseUrl } from "@/test/helpers/env";
import { projections, rowColumns } from "./row-columns";

it("keeps prepared row shapes stable across additive migrations", async () => {
  const client = new Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    // SAFETY: this literal has only its declared, enumerable table names.
    for (const table of Object.keys(projections) as Array<keyof typeof projections>) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table}) ON COMMIT DROP`);
      const prepared = {
        name: table,
        text: `SELECT ${rowColumns(table, "r")} FROM ${table} r LIMIT 0`,
      };
      const before = await client.query(prepared);
      const fields = before.fields.map((field) => field.name);
      expect(new Set(fields).size, table).toBe(fields.length);
      await client.query(`ALTER TABLE ${table} ADD COLUMN migration_probe_ts timestamptz`);
      const after = await client.query(prepared);
      expect(
        after.fields.map((field) => field.name),
        table
      ).toEqual(fields);
    }
  } finally {
    await client.end();
  }
});

it("only accepts identifiers as SQL aliases", () => {
  expect(() => rowColumns("earn_positions", "r; SELECT 1")).toThrow("Invalid SQL table alias");
});
