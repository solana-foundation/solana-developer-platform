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

const migrationFile = "0285_payment_request_native_expiry_writes.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const LEGACY_EXPIRY = "2026-03-08T03:30:00.001-07:00";
const UTC_EXPIRY = "2026-03-08T10:30:00.001Z";
const requestColumns = `id, organization_id, project_id, wallet_id, destination_address,
  token, amount, reference, public_token`;
const requestValues = "$1, $2, $3, 'wallet_0285', 'destination_0285', 'USDC', '10', $1, $1";
let client: Client;
let tenant: Awaited<ReturnType<typeof seedOrgProject>>;

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
  tenant = await seedOrgProject(client, "0285");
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

async function useRuntimeTenant() {
  await client.query(`SET LOCAL ROLE ${TEST_RUNTIME_ROLE}`);
  await client.query("SELECT set_config('app.tenant_isolation_identity', 'tenant', true)");
  await client.query("SELECT set_config('app.tenant_isolation_organization_id', $1, true)", [
    tenant.organizationId,
  ]);
}

function insertLegacy(id: string, expiry: string) {
  return client.query({
    name: "legacy_payment_request_expiry_write",
    text: `INSERT INTO payment_requests (${requestColumns}, expires_at)
      VALUES (${requestValues}, $4) RETURNING id, expires_at`,
    values: [id, tenant.organizationId, tenant.projectId, expiry],
  });
}

function insertNative(id: string, expiry: string | null) {
  return client.query(
    `INSERT INTO payment_requests (${requestColumns}, expires_at_ts)
      VALUES (${requestValues}, $4::timestamptz)`,
    [id, tenant.organizationId, tenant.projectId, expiry]
  );
}

function insertBoth(id: string, expiry: string, legacyExpiry: string) {
  return client.query(
    `INSERT INTO payment_requests (${requestColumns}, expires_at_ts, expires_at)
      VALUES (${requestValues}, $4::timestamptz, $5)`,
    [id, tenant.organizationId, tenant.projectId, expiry, legacyExpiry]
  );
}

async function expiries(id: string) {
  return (
    await client.query(
      `SELECT expires_at, sdp_format_timestamp(expires_at_ts) AS typed_expiry
        FROM payment_requests WHERE id = $1`,
      [id]
    )
  ).rows;
}

it("keeps prepared legacy writes and typed inserts compatible across the cutover", async () => {
  await useRuntimeTenant();
  await insertLegacy("pending_legacy", LEGACY_EXPIRY);
  await client.query(
    "UPDATE payment_requests SET expires_at_ts = NULL WHERE id = 'pending_legacy'"
  );
  await client.query("RESET ROLE");

  await client.query(migrationSql);
  await useRuntimeTenant();
  const legacy = await insertLegacy("old_revision", LEGACY_EXPIRY);
  expect(legacy.rows).toEqual([{ id: "old_revision", expires_at: LEGACY_EXPIRY }]);
  expect(await expiries("old_revision")).toEqual([
    { expires_at: LEGACY_EXPIRY, typed_expiry: UTC_EXPIRY },
  ]);

  await insertNative("new_revision", LEGACY_EXPIRY);
  expect(await expiries("new_revision")).toEqual([
    { expires_at: UTC_EXPIRY, typed_expiry: UTC_EXPIRY },
  ]);

  await insertNative("never_expires", null);
  expect(await expiries("never_expires")).toEqual([{ expires_at: null, typed_expiry: null }]);

  await insertBoth("both_expiries", UTC_EXPIRY, LEGACY_EXPIRY);
  expect(await expiries("both_expiries")).toEqual([
    { expires_at: LEGACY_EXPIRY, typed_expiry: UTC_EXPIRY },
  ]);

  const legacyUpdate = "2026-03-08 02:30:00";
  await client.query("UPDATE payment_requests SET expires_at = $1 WHERE id = 'new_revision'", [
    legacyUpdate,
  ]);
  expect(await expiries("new_revision")).toEqual([
    { expires_at: legacyUpdate, typed_expiry: "2026-03-08T02:30:00.000Z" },
  ]);
  await client.query("UPDATE payment_requests SET expires_at = NULL WHERE id = 'new_revision'");
  expect(await expiries("new_revision")).toEqual([{ expires_at: null, typed_expiry: null }]);

  expect(await expiries("pending_legacy")).toEqual([
    { expires_at: LEGACY_EXPIRY, typed_expiry: null },
  ]);
  await client.query(
    `UPDATE payment_requests SET expires_at_ts = sdp_parse_timestamp(expires_at)
      WHERE id = 'pending_legacy'`
  );
  expect(await expiries("pending_legacy")).toEqual([
    { expires_at: LEGACY_EXPIRY, typed_expiry: UTC_EXPIRY },
  ]);
});

it("rejects inserts whose typed expiry cannot be mirrored exactly", async () => {
  await client.query(migrationSql);
  await useRuntimeTenant();

  await expectSqlstate(
    client,
    () => insertBoth("conflicting", UTC_EXPIRY, "2026-03-08T10:30:00.000Z"),
    "22007"
  );
  await expectSqlstate(
    client,
    () => insertNative("sub_millisecond", "2026-03-08T10:30:00.001001Z"),
    "22007"
  );
  await expectSqlstate(client, () => insertNative("infinite", "infinity"), "22007");
  await expectSqlstate(
    client,
    () => insertBoth("outside_wire_range", "10000-01-01T00:00:00Z", "9999-12-31T23:00:00-01:00"),
    "22007"
  );
  expect(await expiries("conflicting")).toEqual([]);
  expect(await expiries("sub_millisecond")).toEqual([]);
  expect(await expiries("infinite")).toEqual([]);
  expect(await expiries("outside_wire_range")).toEqual([]);
});
