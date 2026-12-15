import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { MIGRATIONS_DIR, openDatabaseBefore, seedOrgProject } from "@/test/helpers/migration-db";

const migrationFile = "0311_payment_subscription_plans_puller_custody_wallet_backfill.sql";
const backfill = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
let client: Client;
let tenant: { organizationId: string; projectId: string };

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  tenant = await seedOrgProject(client, "0311");
  await insertWallet("cwlt_puller", "wallet_puller", "puller_address");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

async function insertWallet(id: string, walletId: string, publicKey: string, status = "active") {
  await client.query(
    `INSERT INTO custody_wallets
       (id, wallet_id, public_key, status, organization_id, project_id, provider, environment)
     SELECT $1, $2, $3, $5, project.organization_id, project.id, 'local', project.environment
       FROM projects project
      WHERE project.id = $4`,
    [id, walletId, publicKey, tenant.projectId, status]
  );
}

async function insertPlan(id: string, status: string, pullerWalletId: string | null) {
  await client.query(
    `INSERT INTO payment_subscription_plans (
       id, organization_id, project_id, owner_wallet_id, owner_address, token, amount,
       period_hours, program_plan_id, status, puller_wallet_id, puller_address
     ) VALUES ($1, $2, $3, 'wallet_owner', 'owner_address', 'mint', '25', 24, $1, $4, $5,
               CASE WHEN $5::text IS NULL THEN NULL ELSE 'puller_address' END)`,
    [id, tenant.organizationId, tenant.projectId, status, pullerWalletId]
  );
}

async function collector(id: string): Promise<string | null> {
  const { rows } = await client.query<{ puller_custody_wallet_id: string | null }>(
    "SELECT puller_custody_wallet_id FROM payment_subscription_plans WHERE id = $1",
    [id]
  );
  return rows[0].puller_custody_wallet_id;
}

it("fills the collector of a claimed or active direct plan from its puller wallet", async () => {
  await insertPlan("plan_active", "active", "wallet_puller");
  await insertPlan("plan_sent", "activation_sent", "wallet_puller");
  await insertPlan("plan_draft", "draft", "wallet_puller");
  await insertPlan("plan_no_puller", "active", null);

  await client.query(backfill);

  expect(await collector("plan_active")).toBe("cwlt_puller");
  expect(await collector("plan_sent")).toBe("cwlt_puller");
  expect(await collector("plan_draft")).toBeNull();
  expect(await collector("plan_no_puller")).toBeNull();
});

it("fills from the active wallet, never a retired one with the same id", async () => {
  // A retired wallet that once held the same id and key.
  await insertWallet("cwlt_puller_twin", "wallet_puller", "puller_address", "inactive");
  await insertPlan("plan_retired_twin", "active", "wallet_puller");
  await insertPlan("plan_retired_only", "active", "wallet_retired");
  await insertWallet("cwlt_retired", "wallet_retired", "puller_address", "inactive");

  await client.query(backfill);

  expect(await collector("plan_retired_twin")).toBe("cwlt_puller");
  expect(await collector("plan_retired_only")).toBeNull();
});
