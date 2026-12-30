import { beforeEach, describe, expect, it, vi } from "vitest";
import { type DatabaseClient, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { claimOwnerTransactionScans } from "@/db/repositories/earn-owner-transaction-scans";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";

const WALLET = "cwlt_position_ledgers";
const ADDRESS = "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF";
const CUSTODY_CLAIM = "claimed-by-wallet";
const OWNER_CLAIM = "claimed-by-address";

let scope: OperationScope;

beforeEach(async () => {
  await seedTestDatabase(env);
  const tenant = await seedEarnAuthzTenant(env, "position_ledgers", { environment: "sandbox" });
  scope = { organizationId: tenant.org.id, projectId: tenant.project.id, environment: "sandbox" };
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    provider: "privy",
    id: WALLET,
    publicKey: ADDRESS,
  });
});

async function insert(table: string, row: Record<string, string>) {
  const columns = Object.keys(row);
  await getDb(env).execute(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    Object.values(row)
  );
}

/** A holding with one deposit on its way. */
async function seedHolding(id: string, columns: Record<string, string>) {
  const { share_mint, token_mint, ...claim } = {
    organization_id: scope.organizationId,
    project_id: scope.projectId,
    environment: scope.environment,
    provider: "veda",
    vault_address: "vault",
    share_mint: "share",
    token_mint: "token",
    ...columns,
  };
  await insert("earn_positions", {
    id,
    kind: "vault_direct",
    label: id,
    share_mint,
    token_mint,
    activated_at: "2026-12-01T00:00:00.000Z",
    ...claim,
  });
  await insert("earn_movements", {
    id: `deposit-${id}`,
    position_id: id,
    execution_model: "vault_direct",
    direction: "deposit",
    status: "submitted",
    denomination: "token",
    amount_requested: "1",
    signature: `signature-${id}`,
    signed_transaction: "AQ==",
    last_valid_block_height: "100",
    request_id: id,
    idempotency_fingerprint: id,
    ...claim,
  });
}

const readLedgers = (positionIds: string[], db: DatabaseClient = getDb(env)) =>
  createPostgresEarnMovementsRepository(db).aggregatePositionLedgers({
    organizationId: scope.organizationId,
    environment: scope.environment,
    positionIds,
    changedSince: "2026-12-01T00:00:00.000Z",
  });

/** How Postgres would run the first statement `send` sends, were every table too large to scan. */
async function explain(send: (db: DatabaseClient) => Promise<unknown>): Promise<string> {
  const db = getDb(env);
  const prepare = db.prepare.bind(db);
  const sent: { sql: string; params: unknown[] }[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...params) => {
      sent.push({ sql, params });
      return bind(...params);
    };
    return statement;
  });
  await send(db).finally(() => spy.mockRestore());
  const { sql, params } = required(sent[0]);
  const plan = await db.transaction(async (tx) => {
    await tx.execute("SET LOCAL enable_seqscan = off");
    return tx.queryMany<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, params);
  });
  return plan.map((line) => line["QUERY PLAN"]).join("\n");
}

describe("position ledgers", () => {
  it.each<{ holding: string; difference: Record<string, string>; shared: boolean }>([
    { holding: "the same holding", difference: {}, shared: true },
    { holding: "another vault", difference: { vault_address: "other-vault" }, shared: false },
    { holding: "another provider", difference: { provider: "kamino" }, shared: false },
    { holding: "another share mint", difference: { share_mint: "other-share" }, shared: false },
    { holding: "another deposit token", difference: { token_mint: "other-token" }, shared: false },
    {
      holding: "another project",
      difference: { project_id: "prj_position_ledgers_production" },
      shared: false,
    },
  ])("a wallet and its own address on $holding share it: $shared", async (other) => {
    await seedHolding(CUSTODY_CLAIM, { custody_wallet_id: WALLET });
    await seedHolding(OWNER_CLAIM, { owner_address: ADDRESS, ...other.difference });
    for (const id of [CUSTODY_CLAIM, OWNER_CLAIM])
      expect((await readLedgers([id])).get(id)).toMatchObject({
        unsettledMovementCount: 1,
        sharedHolding: other.shared,
      });
  });

  it("reaches every build and claim by its key under row security", async () => {
    const plan = await runWithTenantDatabaseIdentity(scope, () =>
      explain((db) => readLedgers([CUSTODY_CLAIM], db))
    );
    // An index scan without these conditions still reads every build, or every holder of a vault.
    expect(plan.match(/Index Cond: \(id = \(attempt\.build_ref ->> 'id'::text\)\)/g)).toHaveLength(
      2
    );
    expect(plan).toMatch(/Index Cond: \(id = \(o\.build_ref ->> 'id'::text\)\)/);
    expect(plan).toMatch(/Index Cond: .*owner_address = wallet\.public_key/);
    expect(plan).toMatch(/Index Cond: .*custody_wallet_id = wallet_1\.id/);
    expect(plan).toMatch(/Index Cond: .*custody_wallet_id = execution\.custody_wallet_id/);
  });

  it("claims owner scans by build key and checks the build again once the review is locked", async () => {
    const plan = await runWithSystemDatabaseIdentity("test:owner-scans", () =>
      explain((db) => claimOwnerTransactionScans(db, "sandbox", false))
    );
    expect(plan).toMatch(/Index Cond: \(id = \(o_1\.build_ref ->> 'id'::text\)\)/);
    // Without this a review replaced during the claim keeps its old build.
    expect(plan).toMatch(/Filter: .*\(b\.id = \(o_1\.build_ref ->> 'id'::text\)\)/);
  });
});
