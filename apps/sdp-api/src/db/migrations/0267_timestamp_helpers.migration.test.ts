import { readFileSync } from "node:fs";
import path from "node:path";
import {
  isStoredDeadlineReached,
  normalizeStoredTimestamp,
  timestampInputSchema,
} from "@sdp/types/timestamps";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectSqlstate, MIGRATIONS_DIR, openDatabaseBefore } from "@/test/helpers/migration-db";

const migrationFile = "0267_timestamp_helpers.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
let client: Client;

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  await client.query("SELECT set_config('TimeZone', $1, true)", [
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]);
  await client.query("SET LOCAL DateStyle TO 'SQL, DMY'");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0267 timestamp helpers", () => {
  it("normalizes offsets, historical UTC text and milliseconds independent of the session", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query(`
      SELECT sdp_format_timestamp(sdp_parse_timestamp('2026-03-08 02:30:00')) AS legacy,
             sdp_format_timestamp(sdp_parse_timestamp('2026-03-08T03:30:00-07:00')) AS with_offset,
             sdp_format_timestamp(sdp_parse_timestamp('2026-03-08T03:30:00+20:02')) AS large_offset,
             sdp_format_timestamp(sdp_parse_timestamp('2026-03-08T02:30:00.1239999Z')) AS precise,
             sdp_format_timestamp(sdp_parse_timestamp(NULL)) AS absent
    `);
    expect(rows).toEqual([
      {
        legacy: "2026-03-08T02:30:00.000Z",
        with_offset: "2026-03-08T10:30:00.000Z",
        large_offset: "2026-03-07T07:28:00.000Z",
        precise: "2026-03-08T02:30:00.123Z",
        absent: null,
      },
    ]);

    await expectSqlstate(
      client,
      () => client.query("SELECT sdp_parse_timestamp('1796832000')"),
      "22007"
    );
    await expectSqlstate(
      client,
      () => client.query("SELECT sdp_parse_timestamp('2026-02-31T12:00:00Z')"),
      "22008"
    );
  });

  it("reads legacy ISO year zero as the correct PostgreSQL instant", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query(`
      SELECT sdp_parse_timestamp('0000-01-01T00:00:00Z')
                = '0001-01-01 00:00:00+00 BC'::timestamptz AS same_instant,
             sdp_parse_timestamp('0000-01-01T00:00:00Z') < now() AS expired,
             sdp_format_timestamp(sdp_parse_timestamp('0000-02-29T00:00:00Z')) AS round_trip
    `);
    expect(rows).toEqual([
      { same_instant: true, expired: true, round_trip: "0000-02-29T00:00:00.000Z" },
    ]);
  });

  it("agrees with application parsing at millisecond deadlines", async () => {
    await client.query(migrationSql);
    const cutoff = "2026-03-08T02:30:00.123Z";
    const cutoffMs = Date.parse(cutoff);
    const cases = [
      {
        stored: "2026-03-08T02:30:00Z",
        normalized: "2026-03-08T02:30:00.000Z",
        reached: true,
        explicitOffset: true,
      },
      {
        stored: "2026-03-08 02:30:00.1229999",
        normalized: "2026-03-08T02:30:00.122Z",
        reached: true,
        explicitOffset: false,
      },
      {
        stored: "2026-03-08T08:15:00.123+05:45",
        normalized: cutoff,
        reached: true,
        explicitOffset: true,
      },
      {
        stored: "2026-03-08T02:30:00.124Z",
        normalized: "2026-03-08T02:30:00.124Z",
        reached: false,
        explicitOffset: true,
      },
    ];
    const { rows } = await client.query(
      `SELECT sdp_format_timestamp(sdp_parse_timestamp(stored)) AS normalized,
              sdp_parse_timestamp(stored) <= $2::timestamptz AS reached
         FROM unnest($1::text[]) WITH ORDINALITY AS samples(stored, ordinal)
        ORDER BY ordinal`,
      [cases.map(({ stored }) => stored), cutoff]
    );
    expect(rows).toEqual(cases.map(({ normalized, reached }) => ({ normalized, reached })));

    for (const { stored, normalized, reached, explicitOffset } of cases) {
      expect(normalizeStoredTimestamp(stored)).toBe(normalized);
      expect(isStoredDeadlineReached(stored, cutoffMs)).toBe(reached);
      expect(isStoredDeadlineReached(new Date(normalized), cutoffMs)).toBe(reached);
      if (explicitOffset) {
        expect(timestampInputSchema.parse(stored)).toBe(normalized);
      } else {
        expect(timestampInputSchema.safeParse(stored).success).toBe(false);
      }
    }
  });

  it("denies admission on unreadable deadlines and permits an absent cutoff", () => {
    expect(isStoredDeadlineReached(new Date(Number.NaN), 0)).toBe(true);
    expect(isStoredDeadlineReached("unreadable", 0)).toBe(true);
    expect(isStoredDeadlineReached(null, 0)).toBe(false);
  });

  it("leaves bad stored dates out of tolerant reads while the strict parser still rejects them", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query(`
      SELECT sdp_format_timestamp(sdp_try_parse_timestamp('2026-03-08T03:30:00-07:00')) AS valid,
             sdp_try_parse_timestamp('bad') AS invalid_shape,
             sdp_try_parse_timestamp('2026-02-31T12:00:00Z') AS invalid_date,
             sdp_try_parse_timestamp(NULL) AS absent
    `);
    expect(rows).toEqual([
      { valid: "2026-03-08T10:30:00.000Z", invalid_shape: null, invalid_date: null, absent: null },
    ]);
    await expectSqlstate(
      client,
      () => client.query("SELECT sdp_parse_timestamp('2026-02-31T12:00:00Z')"),
      "22008"
    );
  });

  it("keeps the previous revision's prepared results compatible with canonical defaults", async () => {
    await client.query(`
      ALTER TABLE schema_migrations ALTER COLUMN applied_at SET DEFAULT timezone('UTC', now())::text
    `);
    const previousWrite = {
      name: "previous_organization_insert",
      text: "INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1) RETURNING *",
    };
    const before = await client.query({ ...previousWrite, values: ["org_timestamp_before"] });

    await client.query(migrationSql);
    const after = await client.query({ ...previousWrite, values: ["org_timestamp_after"] });
    expect(after.fields).toEqual(before.fields);
    expect(before.rows).toEqual([
      expect.objectContaining({
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      }),
    ]);
    expect(after.rows).toEqual([
      expect.objectContaining({
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      }),
    ]);
    const newMigration = await client.query(`
      INSERT INTO schema_migrations (version) VALUES ('0267_probe')
      RETURNING applied_at = sdp_iso_now() AS canonical
    `);
    expect(newMigration.rows).toEqual([{ canonical: true }]);
  });

  it("checks legacy audit intent age in UTC without changing its ledger bytes", async () => {
    // The old verifier must see the legacy UTC string as local time before
    // switching to UTC. Use a fixed offset to reproduce that misread.
    await client.query("SET LOCAL TIME ZONE INTERVAL '-08:00' HOUR TO MINUTE");
    const stored = await client.query<{
      created_at: string;
      ledger_sequence: string;
      entry_hash: string;
    }>(`
      INSERT INTO audit_logs (id, action, resource_type, resource_id, status, metadata, created_at)
      VALUES ('aud_legacy_0267', 'maintenance', 'audit_ledger', 'intent_0267', 'success',
              '{"auditPhase":"intent"}',
              to_char((statement_timestamp() - interval '20 minutes') AT TIME ZONE 'UTC',
                      'YYYY-MM-DD HH24:MI:SS'))
      RETURNING created_at, ledger_sequence::text, encode(entry_hash, 'hex') AS entry_hash
    `);
    const intent = stored.rows[0];
    if (!intent) throw new Error("Missing audit intent");

    const verify = () =>
      client.query(
        `SELECT valid, checked_entries::int, unresolved_critical_intents::int,
                encode(head_hash, 'hex') AS head_hash
           FROM sdp_verify_audit_ledger($1, $2)`,
        [intent.ledger_sequence, intent.entry_hash]
      );
    expect((await verify()).rows).toEqual([
      {
        valid: true,
        checked_entries: 1,
        unresolved_critical_intents: 0,
        head_hash: intent.entry_hash,
      },
    ]);

    await client.query(migrationSql);
    expect((await verify()).rows).toEqual([
      {
        valid: false,
        checked_entries: 1,
        unresolved_critical_intents: 1,
        head_hash: intent.entry_hash,
      },
    ]);
    const after = await client.query(`
      SELECT created_at, ledger_sequence::text, encode(entry_hash, 'hex') AS entry_hash
        FROM audit_logs WHERE id = 'aud_legacy_0267'
    `);
    expect(after.rows).toEqual(stored.rows);
  });
});
