import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
} from "@/test/helpers/migration-db";
import { TEST_RUNTIME_ROLE } from "@/test/runtime-role";

const parityFile = "0303_payment_request_expiry_parity.sql";
const paritySql = readFileSync(path.join(MIGRATIONS_DIR, parityFile), "utf8");
const validateSql = readFileSync(
  path.join(MIGRATIONS_DIR, "0304_validate_payment_request_expiry.sql"),
  "utf8"
);
const OFFSET = "2026-03-08T03:30:00.001-07:00";
const UTC = "2026-03-08T10:30:00.001Z";
let client: Client;
let tenant: Awaited<ReturnType<typeof seedOrgProject>>;

beforeAll(async () => {
  client = await openDatabaseBefore(parityFile);
  tenant = await seedOrgProject(client, "0303");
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

function insert(id: string, text: string | null, instant: string | null) {
  return client.query(
    `INSERT INTO payment_requests (
       id, organization_id, project_id, wallet_id, destination_address, token,
       amount, reference, public_token, expires_at, expires_at_ts
     ) VALUES ($1, $2, $3, 'wallet_0303', 'destination_0303', 'USDC',
               '10', $1, $1, $4, $5::timestamptz)`,
    [id, tenant.organizationId, tenant.projectId, text, instant]
  );
}

it("stops before restricting updates to requests with a pending backfill", async () => {
  await insert("pending", OFFSET, null);
  await client.query("UPDATE payment_requests SET expires_at_ts = NULL WHERE id = 'pending'");
  await expectSqlstate(client, () => client.query(paritySql), "P0001");
  await client.query("UPDATE payment_requests SET updated_at = sdp_iso_now() WHERE id = 'pending'");
});

it.each([
  { label: "missing legacy expiry", text: null, instant: UTC },
  { label: "mismatched expiry", text: OFFSET, instant: "2026-03-08T10:30:00.002Z" },
  { label: "malformed expiry", text: "invalid", instant: UTC },
  { label: "impossible date", text: "2026-02-31 00:00:00", instant: UTC },
  {
    label: "out-of-range instant",
    text: "9999-12-31T23:59:59-01:00",
    instant: "10000-01-01 00:59:59+00",
  },
])("blocks cutover on a historical $label", async ({ text, instant }) => {
  await client.query("ALTER TABLE payment_requests DISABLE TRIGGER payment_request_expiry_instant");
  await insert("historical", text, instant);
  await client.query("ALTER TABLE payment_requests ENABLE TRIGGER payment_request_expiry_instant");

  await expectSqlstate(client, () => client.query(paritySql), "P0001");
  await client.query(
    "UPDATE payment_requests SET updated_at = sdp_iso_now() WHERE id = 'historical'"
  );
  await expectSqlstate(
    client,
    () => client.query("SELECT sdp_payment_request_is_live(NULL::timestamptz)"),
    "42883"
  );
  await expectSqlstate(
    client,
    () => client.query("SELECT sdp_payment_request_expiry_text(NULL::timestamptz)"),
    "42883"
  );
});

it.each([
  "ALTER TABLE payment_requests DISABLE TRIGGER payment_request_expiry_instant",
  "DROP TRIGGER payment_request_expiry_instant ON payment_requests",
  `CREATE OR REPLACE FUNCTION sdp_mirror_payment_request_expiry() RETURNS trigger
   LANGUAGE plpgsql AS $$ BEGIN
     NEW.expires_at_ts := sdp_parse_timestamp(NEW.expires_at);
     RETURN NEW;
   END; $$`,
])("requires the native-write mirror after %s", async (statement) => {
  await client.query(paritySql);
  await client.query(statement);
  await expect(client.query(validateSql)).rejects.toThrow("requires the 0285 mirror");
});

it("protects the validation window and allows both writers after validation", async () => {
  await insert("prior", OFFSET, null);
  await client.query(paritySql);
  await expectSqlstate(
    client,
    () => client.query("UPDATE payment_requests SET expires_at_ts = NULL WHERE id = 'prior'"),
    "23514",
    "payment_request_expiry_matches"
  );
  await client.query(validateSql);
  await client.query(`SET LOCAL ROLE ${TEST_RUNTIME_ROLE}`);
  await client.query("SELECT set_config('app.tenant_isolation_identity', 'tenant', true)");
  await client.query("SELECT set_config('app.tenant_isolation_organization_id', $1, true)", [
    tenant.organizationId,
  ]);
  await insert("legacy", OFFSET, null);
  await insert("native", null, UTC);
  await insert("never", null, null);
  const { rows } = await client.query(`
    SELECT id, expires_at, sdp_payment_request_expiry_text(expires_at_ts) AS expiry
    FROM payment_requests ORDER BY id`);
  expect(rows).toEqual([
    { id: "legacy", expires_at: OFFSET, expiry: UTC },
    { id: "native", expires_at: UTC, expiry: UTC },
    { id: "never", expires_at: null, expiry: null },
    { id: "prior", expires_at: OFFSET, expiry: UTC },
  ]);
  const live = await client.query(`
    SELECT sdp_payment_request_is_live(NULL) AS unbounded,
           sdp_payment_request_is_live(now()) AS boundary,
           sdp_payment_request_is_live(now() + interval '1 millisecond') AS later`);
  expect(live.rows).toEqual([{ unbounded: true, boundary: false, later: true }]);
  await expectSqlstate(
    client,
    () => client.query("UPDATE payment_requests SET expires_at_ts = NULL WHERE id = 'native'"),
    "23514",
    "payment_request_expiry_matches"
  );
});
