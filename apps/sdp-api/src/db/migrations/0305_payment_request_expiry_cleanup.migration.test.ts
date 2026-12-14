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

const prepareFile = "0305_prepare_payment_request_expiry_cleanup.sql";
const prepareSql = readFileSync(path.join(MIGRATIONS_DIR, prepareFile), "utf8");
const validateSql = readFileSync(
  path.join(MIGRATIONS_DIR, "0306_validate_payment_request_expiry_cleanup.sql"),
  "utf8"
);
const dropSql = readFileSync(
  path.join(MIGRATIONS_DIR, "0307_drop_payment_request_expiry_text.sql"),
  "utf8"
);
const OFFSET = "2026-03-08T03:30:00.001000-07:00";
const UTC = "2026-03-08T10:30:00.001Z";
let client: Client;
let tenant: Awaited<ReturnType<typeof seedOrgProject>>;

beforeAll(async () => {
  client = await openDatabaseBefore(prepareFile);
  tenant = await seedOrgProject(client, "0305");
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

function insert(id: string, column: "expires_at" | "expires_at_ts", expiry: string | null) {
  return client.query(
    `INSERT INTO payment_requests (
       id, organization_id, project_id, wallet_id, destination_address, token,
       amount, reference, public_token, ${column}
     ) VALUES ($1, $2, $3, 'wallet_0305', 'destination_0305', 'USDC',
               '10', $1, $1, $4)`,
    [id, tenant.organizationId, tenant.projectId, expiry]
  );
}

async function prepare() {
  await client.query(prepareSql);
  await client.query(validateSql);
}

it("protects significant fractional digits before and during cleanup", async () => {
  const fine = "2026-03-08T03:30:00.0010001-07:00";
  await insert("prior", "expires_at", fine);
  await expectSqlstate(client, () => client.query(prepareSql), "P0001");
  await client.query("UPDATE payment_requests SET expires_at = $1 WHERE id = 'prior'", [OFFSET]);
  await client.query(prepareSql);
  await expectSqlstate(
    client,
    () => insert("new", "expires_at", fine),
    "23514",
    "payment_request_expiry_exact"
  );
  await expectSqlstate(client, () => client.query(dropSql), "P0001");
});

it("checks actual parity even if the historical constraint was weakened", async () => {
  await insert("prior", "expires_at", OFFSET);
  await client.query("ALTER TABLE payment_requests DROP CONSTRAINT payment_request_expiry_matches");
  await client.query("UPDATE payment_requests SET expires_at_ts = NULL WHERE id = 'prior'");
  await client.query(prepareSql);
  await expectSqlstate(
    client,
    () => client.query(validateSql),
    "23514",
    "payment_request_expiry_exact"
  );
});

it.each([
  "ALTER TABLE payment_requests DROP CONSTRAINT payment_request_expiry_matches",
  "ALTER TABLE payment_requests DISABLE TRIGGER payment_request_expiry_instant",
  "DROP INDEX idx_payment_requests_status_expiry_instant",
  "ALTER TABLE payment_requests ADD CONSTRAINT unexpected_check CHECK (expires_at IS NULL)",
  "CREATE INDEX unexpected_expiry_index ON payment_requests(id) WHERE expires_at IS NOT NULL",
  "DROP FUNCTION sdp_payment_request_is_live(timestamptz)",
])("refuses a changed cutover dependency after %s", async (statement) => {
  await prepare();
  await client.query(statement);
  await expectSqlstate(client, () => client.query(dropSql), "P0001");
  await client.query("SELECT expires_at FROM payment_requests");
});

it("rolls the whole drop back if a view still references the text", async () => {
  await prepare();
  await client.query("CREATE VIEW dependent_requests AS SELECT expires_at FROM payment_requests");
  await expectSqlstate(client, () => client.query(dropSql), "2BP01");
  await insert("legacy", "expires_at", OFFSET);
  const { rows } = await client.query(`
    SELECT sdp_payment_request_expiry_text(expires_at_ts) AS expiry
    FROM payment_requests WHERE id = 'legacy'`);
  expect(rows).toEqual([{ expiry: UTC }]);
});

it("preserves rows, prepared reads and native expiry enforcement through the drop", async () => {
  await insert("legacy", "expires_at", OFFSET);
  await insert("never", "expires_at_ts", null);
  const read = () =>
    client.query({
      name: "payment_request_expiry_after_cleanup",
      text: `SELECT id, sdp_payment_request_expiry_text(expires_at_ts) AS expiry,
           sdp_payment_request_is_live(expires_at_ts) AS live
           FROM payment_requests ORDER BY id`,
    });
  const prior = await read();
  const snapshots = await client.query(
    "SELECT to_jsonb(p) - 'expires_at' AS row FROM payment_requests p ORDER BY id"
  );
  await prepare();
  await client.query(dropSql);
  expect(
    (await client.query("SELECT to_jsonb(p) AS row FROM payment_requests p ORDER BY id")).rows
  ).toEqual(snapshots.rows);
  const retired = await client.query(`
    SELECT to_regclass('idx_payment_requests_awaiting') AS awaiting,
           to_regclass('idx_payment_requests_expired_expires_at') AS expired,
           to_regclass('idx_payment_requests_expiry_backfill_pending') AS pending,
           to_regprocedure('sdp_mirror_payment_request_expiry()') AS mirror,
           to_regclass('idx_payment_requests_status_expiry_instant') IS NOT NULL AS indexed`);
  expect(retired.rows).toEqual([
    { awaiting: null, expired: null, pending: null, mirror: null, indexed: true },
  ]);
  await expectSqlstate(
    client,
    () => client.query("SELECT expires_at FROM payment_requests"),
    "42703"
  );
  await client.query(`SET LOCAL ROLE ${TEST_RUNTIME_ROLE}`);
  await client.query("SELECT set_config('app.tenant_isolation_identity', 'tenant', true)");
  await client.query("SELECT set_config('app.tenant_isolation_organization_id', $1, true)", [
    tenant.organizationId,
  ]);
  expect((await read()).rows).toEqual(prior.rows);
  await insert("lapsed", "expires_at_ts", "2000-01-02T03:04:05.001Z");
  await insert("permanent", "expires_at_ts", null);
  expect((await read()).rows).toEqual(
    expect.arrayContaining([
      { id: "legacy", expiry: UTC, live: expect.any(Boolean) },
      { id: "lapsed", expiry: "2000-01-02T03:04:05.001Z", live: false },
      { id: "permanent", expiry: null, live: true },
    ])
  );
  for (const invalid of ["infinity", "10000-01-01 00:00:00+00", "2026-03-08T10:30:00.001001Z"]) {
    await expectSqlstate(
      client,
      () => insert("invalid", "expires_at_ts", invalid),
      "23514",
      "payment_request_expiry_wire"
    );
  }
});
