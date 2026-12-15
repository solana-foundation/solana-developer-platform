import { readFileSync } from "node:fs";
import path from "node:path";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  RAISE_EXCEPTION,
  seedOrgProject,
} from "@/test/helpers/migration-db";

const migrationFile = "0276_earn_positions_created_at_utc.sql";
const addCheck = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const validateCheck = readFileSync(
  path.join(MIGRATIONS_DIR, "0277_validate_earn_positions_created_at_utc.sql"),
  "utf8"
);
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
  await seedOrgProject(client, "0276");
  await insertPosition("existing");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

async function insertPosition(id: string) {
  const { rows } = await client.query<{ created_at: string }>(
    `INSERT INTO earn_positions
       (id, organization_id, project_id, environment, provider, kind,
        owner_address, vault_address, share_mint, token_mint, label)
     VALUES ($1, 'org_0276', 'proj_0276', 'sandbox', 'veda', 'vault_direct',
             repeat('a', 32), $1, 'share', 'token', 'Holding')
     RETURNING created_at`,
    [id]
  );
  return rows[0].created_at;
}

function setCreatedAt(value: string) {
  return client.query("UPDATE earn_positions SET created_at = $1 WHERE id = 'existing'", [value]);
}

async function validationState() {
  const { rows } = await client.query(
    `SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'earn_positions'::regclass AND conname = 'earn_positions_created_at_utc'`
  );
  return rows;
}

it.each(["2026-03-08 02:30:00", "2026-03-08T03:30:00.000-07:00", "2026-02-31T12:00:00.000Z"])(
  "stops before enforcing the check when a historical clock is %s",
  async (value) => {
    await setCreatedAt(value);
    await expectSqlstate(client, () => client.query(addCheck), RAISE_EXCEPTION);
    expect(await validationState()).toEqual([]);
    const { rows } = await client.query(
      "UPDATE earn_positions SET label = 'Updated' WHERE id = 'existing' RETURNING created_at"
    );
    expect(rows).toEqual([{ created_at: value }]);
  }
);

it("keeps the previous writer working and enforces UTC milliseconds before validation", async () => {
  const original = "2024-02-29T23:59:59.001Z";
  await setCreatedAt(original);
  await client.query(addCheck);
  expect(await validationState()).toEqual([{ convalidated: false }]);
  expect(utcTimestampSchema.safeParse(await insertPosition("new")).success).toBe(true);
  for (const value of [
    "2024-02-29T23:59:59Z",
    "2024-02-29T23:59:59.0010Z",
    "2024-02-29T23:59:59.001+00:00",
    "2024-02-29 23:59:59.001",
  ]) {
    await expectSqlstate(
      client,
      () => setCreatedAt(value),
      CHECK_VIOLATION,
      "earn_positions_created_at_utc"
    );
  }
  await expectSqlstate(client, () => setCreatedAt("unreadable"), "22007");
  await expectSqlstate(client, () => setCreatedAt("2026-02-31T12:00:00.000Z"), "22008");
  await client.query(validateCheck);
  expect(await validationState()).toEqual([{ convalidated: true }]);
  const { rows } = await client.query(
    "SELECT created_at FROM earn_positions WHERE id = 'existing'"
  );
  expect(rows).toEqual([{ created_at: original }]);
});
