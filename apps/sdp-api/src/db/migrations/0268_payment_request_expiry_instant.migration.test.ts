import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeDatabasePools, type DatabaseClient, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresPaymentRequestsRepository } from "@/db/repositories/payment-requests.repository.postgres";
import { runBackofficeCommand } from "@/services/backoffice-ops";
import { runPaymentRequestExpiryBackfill } from "@/services/payment-request-expiry-backfill";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { MIGRATIONS_DIR, openDatabaseBefore, seedOrgProject } from "@/test/helpers/migration-db";
import type { Env } from "@/types/env";

const migrationFile = "0268_payment_request_expiry_instant.sql";
const indexMigrationFile = "0269_payment_request_expiry_backfill_index.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const BASE = "2026-03-08T10:30:00Z";
const LOCKED = "request_0268_0001";
let client: Client;
let runtimeEnv: Env;
let runtime: DatabaseClient;
let tenant: Awaited<ReturnType<typeof seedOrgProject>>;

beforeEach(async () => {
  client = await openDatabaseBefore(migrationFile);
  tenant = await seedOrgProject(client, "0268");
  const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
  const database = rows[0];
  if (!database || !env.DATABASE_URL) throw new Error("Missing expiry test database");
  const url = new URL(env.DATABASE_URL);
  url.pathname = `/${database.name}`;
  runtimeEnv = { ...env, DATABASE_URL: url.toString() };
  runtime = getDb(runtimeEnv);
}, 60_000);

afterEach(async () => {
  await Promise.all([client.end(), closeDatabasePools()]);
});

async function seedRequests(prefix: string, count: number, expiry: string | null) {
  await client.query(
    `INSERT INTO payment_requests (
       id, organization_id, project_id, wallet_id, destination_address, token, amount,
       reference, public_token, expires_at
     )
     SELECT id, $2, $3, 'wallet_0268', 'destination_0268', 'USDC', '10', id, id, $4
     FROM (SELECT $1::text || lpad(i::text, 4, '0') AS id
           FROM generate_series(1, $5::int) AS i) AS fixture`,
    [prefix, tenant.organizationId, tenant.projectId, expiry, count]
  );
}

function run(operation: "check" | "backfill") {
  return runWithSystemDatabaseIdentity("test:payment-expiry", () =>
    runBackofficeCommand(runtimeEnv, { operation })
  );
}

it("rolls back native creates that would lose their expiry to the old mirror", async () => {
  await client.query(migrationSql);
  const { wallet } = await runWithTenantDatabaseIdentity(tenant, () =>
    seedManagedCustodyWallet(runtime, { ...tenant, provider: "local" })
  );
  const repo = createPostgresPaymentRequestsRepository(runtime);

  await expect(
    runWithTenantDatabaseIdentity(tenant, () =>
      repo.createPaymentRequest({
        organizationId: tenant.organizationId,
        projectId: tenant.projectId,
        custodyWalletId: wallet.id,
        walletId: wallet.walletId,
        destinationAddress: wallet.publicKey,
        token: "USDC",
        amount: "10",
        expiresAt: BASE,
        createdBy: tenant.userId,
      })
    )
  ).rejects.toThrow("payment request expiry did not round-trip through the compatibility mirror");
  expect(
    (
      await client.query("SELECT id FROM payment_requests WHERE project_id = $1", [
        tenant.projectId,
      ])
    ).rows
  ).toEqual([]);
});

it("mirrors old writes, resumes after a locked batch, and verifies instants as the runtime role", async () => {
  await seedRequests("request_0268_", 500, BASE);
  await seedRequests("offset_0268_", 1, "2026-03-08T03:30:00.001-07:00");
  await seedRequests("never_0268_", 1, null);
  await seedRequests("bad_0268_", 1, "2026-02-31T10:30:00Z");
  const readLegacy = () =>
    client.query({
      name: "old_expiry_projection",
      text: "SELECT id, expires_at, updated_at, lifecycle FROM payment_requests WHERE id = $1",
      values: [LOCKED],
    });
  const before = await readLegacy();

  await client.query("SELECT set_config('TimeZone', $1, false)", [
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]);
  await client.query(migrationSql);
  await seedRequests("completed_0268_", 7500, BASE);
  await client.query(readFileSync(path.join(MIGRATIONS_DIR, indexMigrationFile), "utf8"));
  await client.query("ANALYZE payment_requests");
  const plan = await runWithSystemDatabaseIdentity("test:payment-expiry", () =>
    runtime.queryMany(`EXPLAIN (COSTS OFF)
      SELECT id FROM payment_requests
      WHERE expires_at IS NOT NULL AND expires_at_ts IS NULL
      ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED`)
  );
  expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
    "idx_payment_requests_expiry_backfill_pending"
  );
  expect((await readLegacy()).rows).toEqual(before.rows);
  await expect(run("backfill")).rejects.toThrow("found a malformed legacy timestamp");
  expect(
    (await client.query("SELECT expires_at_ts FROM payment_requests WHERE id = $1", [LOCKED])).rows
  ).toEqual([{ expires_at_ts: null }]);
  await client.query("DELETE FROM payment_requests WHERE id = 'bad_0268_0001'");
  await expect(
    runWithTenantDatabaseIdentity(tenant, () => runPaymentRequestExpiryBackfill(runtime, "check"))
  ).rejects.toThrow("requires a system database identity");
  await expect(run("check")).resolves.toEqual({
    operation: "check",
    updated: 0,
    pending: 501,
    mismatched: 0,
  });

  await client.query("BEGIN");
  try {
    await client.query("SELECT id FROM payment_requests WHERE id = $1 FOR UPDATE", [LOCKED]);
    await expect(run("backfill")).resolves.toEqual({
      operation: "backfill",
      updated: 500,
      pending: 1,
      mismatched: 0,
    });
  } finally {
    await client.query("ROLLBACK");
  }
  await expect(run("backfill")).resolves.toEqual({
    operation: "backfill",
    updated: 1,
    pending: 0,
    mismatched: 0,
  });
  await expect(run("backfill")).resolves.toMatchObject({ updated: 0, pending: 0, mismatched: 0 });
  expect((await readLegacy()).rows).toEqual(before.rows);

  const typed = async (id: string) =>
    (
      await client.query(
        "SELECT sdp_format_timestamp(expires_at_ts) AS expiry FROM payment_requests WHERE id = $1",
        [id]
      )
    ).rows;
  expect(await typed("offset_0268_0001")).toEqual([{ expiry: "2026-03-08T10:30:00.001Z" }]);
  expect(await typed("never_0268_0001")).toEqual([{ expiry: null }]);
  await seedRequests("fresh_0268_", 1, "2026-03-08 02:30:00");
  expect(await typed("fresh_0268_0001")).toEqual([{ expiry: "2026-03-08T02:30:00.000Z" }]);
  await client.query("UPDATE payment_requests SET expires_at = $1 WHERE id = 'fresh_0268_0001'", [
    BASE,
  ]);
  expect(await typed("fresh_0268_0001")).toEqual([{ expiry: "2026-03-08T10:30:00.000Z" }]);
  await client.query("UPDATE payment_requests SET expires_at = NULL WHERE id = 'fresh_0268_0001'");
  expect(await typed("fresh_0268_0001")).toEqual([{ expiry: null }]);
  await expect(run("check")).resolves.toMatchObject({ pending: 0, mismatched: 0 });

  // Matching mirrors outside the four-digit UTC range still block cutover.
  await seedRequests("outside_0268_", 1, "9999-12-31T23:59:59-01:00");
  await expect(run("backfill")).resolves.toMatchObject({ updated: 0, pending: 0, mismatched: 1 });
  await client.query("DELETE FROM payment_requests WHERE id = 'outside_0268_0001'");

  await client.query("UPDATE payment_requests SET expires_at_ts = now() WHERE id = $1", [LOCKED]);
  await expect(run("backfill")).resolves.toMatchObject({ updated: 0, pending: 0, mismatched: 1 });
});

it("keeps historical malformed expiries readable after enabling strict expiry writes", async () => {
  const malformed = "2026-02-31T12:00:00Z";
  const { wallet } = await runWithTenantDatabaseIdentity(tenant, () =>
    seedManagedCustodyWallet(runtime, { ...tenant, provider: "local" })
  );
  await client.query(
    `INSERT INTO payment_requests (
       id, organization_id, project_id, custody_wallet_id, wallet_id, destination_address,
       token, amount, reference, public_token, expires_at, status, canceled_at,
       canceled_by_user_id, signature_scan_stuck_signature, signature_scan_stuck_since
     )
     SELECT id, $1, $2, $3, $4, $5, 'USDC', '10', id, id, expiry, status, canceled_at,
            CASE WHEN canceled_at IS NOT NULL THEN $6 END,
            stuck_signature, CASE WHEN stuck_signature IS NOT NULL THEN $8 END
     FROM (VALUES
       ('no_expiry', 'awaiting_payment', NULL, NULL, NULL),
       ('legacy', 'awaiting_payment', '2000-01-02 03:04:05', NULL, NULL),
       ('malformed', 'awaiting_payment', $7, NULL, NULL),
       ('lapsed', 'expired', $8, NULL, NULL),
       ('broken', 'expired', $7, NULL, 'unresolved_signature'),
       ('canceled', 'canceled', $7, $8, NULL),
       ('bad_cutoff', 'canceled', NULL, $7, 'invalid_cutoff_signature')
     ) AS fixtures(id, status, expiry, canceled_at, stuck_signature)`,
    [
      tenant.organizationId,
      tenant.projectId,
      wallet.id,
      wallet.walletId,
      wallet.publicKey,
      tenant.userId,
      malformed,
      BASE,
    ]
  );
  await client.query(migrationSql);

  const repo = createPostgresPaymentRequestsRepository(runtime);
  const list = (status?: "awaiting_payment" | "expired") =>
    runWithTenantDatabaseIdentity(tenant, () =>
      repo.listPaymentRequests({
        organizationId: tenant.organizationId,
        projectId: tenant.projectId,
        status,
        limit: 50,
        offset: 0,
      })
    );

  const all = await list();
  expect(all.total).toBe(7);
  expect(all.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "malformed", status: "expired", expires_at: null }),
      expect.objectContaining({ id: "legacy", expires_at: "2000-01-02T03:04:05.000Z" }),
      expect.objectContaining({ id: "no_expiry", status: "awaiting_payment", expires_at: null }),
    ])
  );
  const open = await list("awaiting_payment");
  expect(open.total).toBe(1);
  expect(open.rows.map((row) => row.id)).toEqual(["no_expiry"]);
  const expired = await list("expired");
  expect(expired.total).toBe(4);
  expect(expired.rows.map((row) => row.id).sort()).toEqual([
    "broken",
    "lapsed",
    "legacy",
    "malformed",
  ]);

  const rows = await runWithSystemDatabaseIdentity("test:payment-expiry", () =>
    repo.listClosedPaymentRequestsForLateCheck({
      environment: "sandbox",
      closedSince: "2026-03-08T00:00:00.000Z",
      checkedBefore: BASE,
      limit: 10,
    })
  );
  expect(rows.map((row) => row.id).sort()).toEqual(["canceled", "lapsed"]);
  expect(rows.find((row) => row.id === "canceled")).toMatchObject({
    status: "canceled",
    expires_at: null,
  });
  await expect(
    runWithSystemDatabaseIdentity("test:payment-expiry", () =>
      repo.getPaymentRequestByPublicToken("malformed")
    )
  ).rejects.toThrow();

  const stored = await client.query(
    "SELECT expires_at, expires_at_ts FROM payment_requests WHERE id = 'malformed'"
  );
  expect(stored.rows).toEqual([{ expires_at: malformed, expires_at_ts: null }]);
  await expect(
    client.query("UPDATE payment_requests SET expires_at = $1 WHERE id = 'no_expiry'", [malformed])
  ).rejects.toMatchObject({ code: "22008" });
});
