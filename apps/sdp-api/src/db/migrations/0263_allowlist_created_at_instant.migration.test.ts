import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, openDatabaseBefore } from "@/test/helpers/migration-db";

const migrationFile = "0263_allowlist_created_at_instant.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
let client: Client;

afterAll(async () => {
  await client.end();
});

describe("0263 allowlist creation instant", () => {
  it("keeps the previous revision's prepared writes and reads compatible", async () => {
    client = await openDatabaseBefore(migrationFile);
    await client.query("SET TimeZone TO 'America/Los_Angeles'");
    const previousInsert = {
      name: "previous_allowlist_insert",
      text: `INSERT INTO allowlist (id, type, value, tier, notes, status, created_at)
             VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
    };
    const previousList = {
      name: "previous_allowlist_list",
      text: `SELECT id, type, value, tier, notes, status, created_at FROM allowlist
             ORDER BY created_at DESC`,
    };
    await client.query({
      ...previousInsert,
      values: [
        "older_encoding",
        "domain",
        "older.example",
        "standard",
        null,
        "2026-12-09 16:00:00",
      ],
    });
    const before = await client.query(previousList);

    await client.query(migrationSql);
    await client.query({
      ...previousInsert,
      values: [
        "newer_encoding",
        "domain",
        "newer.example",
        "standard",
        null,
        "2026-12-09T12:00:00.000Z",
      ],
    });
    const after = await client.query(previousList);
    expect(after.fields).toEqual(before.fields);
    expect(after.rows).toEqual([
      expect.objectContaining({ id: "newer_encoding", created_at: "2026-12-09T12:00:00.000Z" }),
      ...before.rows,
    ]);

    const readThrough = await client.query(`
      SELECT id, sdp_format_timestamp(created_at_instant) AS native_timestamp,
             sdp_format_timestamp(COALESCE(created_at_instant, sdp_parse_timestamp(created_at))) AS created_at
        FROM allowlist
        ORDER BY COALESCE(created_at_instant, sdp_parse_timestamp(created_at)) DESC, id DESC
    `);
    expect(readThrough.rows).toEqual([
      { id: "older_encoding", native_timestamp: null, created_at: "2026-12-09T16:00:00.000Z" },
      {
        id: "newer_encoding",
        native_timestamp: "2026-12-09T12:00:00.000Z",
        created_at: "2026-12-09T12:00:00.000Z",
      },
    ]);

    const update = await client.query(`
      UPDATE allowlist SET created_at = '2026-12-09 18:30:00' WHERE id = 'older_encoding'
      RETURNING created_at, sdp_format_timestamp(created_at_instant) AS native_timestamp
    `);
    expect(update.rows).toEqual([
      { created_at: "2026-12-09 18:30:00", native_timestamp: "2026-12-09T18:30:00.000Z" },
    ]);
  }, 60_000);
});
