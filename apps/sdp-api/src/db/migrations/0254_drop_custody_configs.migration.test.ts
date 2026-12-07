import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  RAISE_EXCEPTION,
  seedOrgProject,
  seedStoredProviderCredential,
} from "@/test/helpers/migration-db";

const migrationFile = "0254_drop_custody_configs.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const ORG = "org_0254";
const SANDBOX = "proj_0254";
const PRODUCTION = "proj_0254_production";
let client: Client;

// Wallets the previous image left without scope, each under a config or a Connection.
async function seedUnscopedWallets(): Promise<void> {
  await client.query(
    `INSERT INTO custody_configs (id, organization_id, project_id, provider, config_encrypted, status)
     VALUES ('cfg_privy', $1, $2, 'privy', 'test-only', 'active'),
            ('cfg_archived', $1, $2, 'privy', 'test-only', 'archived'),
            ('cfg_local', $1, $2, 'local', 'test-only', 'active')`,
    [ORG, SANDBOX]
  );
  await seedStoredProviderCredential(client, {
    id: "pcred_0254",
    label: "Privy",
    organizationId: ORG,
    projectId: PRODUCTION,
    userId: "user_0254",
    provider: "privy",
  });
  await client.query(
    `INSERT INTO custody_connections
       (id, organization_id, project_id, provider, scope, provider_credential_id,
        provider_credential_scope_key, status)
     VALUES ('conn_privy', $1, $2, 'privy', 'project', 'pcred_0254', $2, 'pending')`,
    [ORG, PRODUCTION]
  );
  await client.query("ALTER TABLE custody_wallets DISABLE TRIGGER custody_wallets_fill_scope");
  await client.query(
    `INSERT INTO custody_wallets (id, custody_config_id, custody_connection_id, wallet_id, public_key, status)
     VALUES ('cw_config', 'cfg_privy', NULL, 'wal_config', 'cw_config', 'active'),
            ('cw_archived', 'cfg_archived', NULL, 'wal_archived', 'cw_archived', 'active'),
            ('cw_local', 'cfg_local', NULL, 'wal_local', 'cw_local', 'active'),
            ('cw_byok', NULL, 'conn_privy', 'wal_byok', 'cw_byok', 'active')`
  );
}

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  await seedOrgProject(client, "0254");
  await seedUnscopedWallets();
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0254 drop custody configs", () => {
  it("fills each wallet's scope from its config or Connection and deactivates wallets under an archived or local config", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query({
      text: `SELECT id, organization_id, project_id, provider, environment, status
               FROM custody_wallets ORDER BY id`,
      rowMode: "array",
    });
    expect(rows).toEqual([
      ["cw_archived", ORG, SANDBOX, "privy", "sandbox", "inactive"],
      ["cw_byok", ORG, PRODUCTION, "privy", "production", "active"],
      ["cw_config", ORG, SANDBOX, "privy", "sandbox", "active"],
      ["cw_local", ORG, SANDBOX, "local", "sandbox", "inactive"],
    ]);
  });

  it("requires every wallet's scope and drops the config column and table", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query({
      text: `SELECT column_name, is_nullable FROM information_schema.columns
              WHERE table_name = 'custody_wallets'
                AND column_name IN ('organization_id', 'project_id', 'provider', 'environment',
                                    'custody_config_id')
              ORDER BY column_name`,
      rowMode: "array",
    });
    expect(rows).toEqual([
      ["environment", "NO"],
      ["organization_id", "NO"],
      ["project_id", "NO"],
      ["provider", "NO"],
    ]);
    expect((await client.query("SELECT to_regclass('custody_configs') AS configs")).rows).toEqual([
      { configs: null },
    ]);
  });

  it("refuses to run while a function still reads custody configs", async () => {
    await client.query(
      "CREATE FUNCTION count_custody_configs() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM custody_configs $$"
    );

    await expectSqlstate(client, () => client.query(migrationSql), RAISE_EXCEPTION);
  });
});
