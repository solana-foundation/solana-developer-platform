import { readFileSync } from "node:fs";
import path from "node:path";
import type { CustodyProvider, CustodyWalletStatus } from "@sdp/types/custody";
import type { ProjectEnvironment } from "@sdp/types/projects";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  FK_VIOLATION,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
  seedStoredProviderCredential,
  UNIQUE_VIOLATION,
} from "@/test/helpers/migration-db";

const migrationFile = "0251_custody_wallet_scope.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const ORG = "org_0251";
const OTHER_ORG = "org_0251_other";
const SANDBOX = "proj_0251";
const PRODUCTION = "proj_0251_production";
let client: Client;

interface WalletRow {
  id: string;
  configId: string | null;
  connectionId: string | null;
  walletId: string;
  status: CustodyWalletStatus;
  organizationId: string | null;
  projectId: string | null;
  provider: CustodyProvider | null;
  environment: ProjectEnvironment | null;
}

const managed = (row: Partial<WalletRow>): WalletRow => ({
  id: "cw_probe",
  configId: "cfg_privy",
  connectionId: null,
  walletId: "wal_probe",
  status: "active",
  organizationId: ORG,
  projectId: SANDBOX,
  provider: "privy",
  environment: "sandbox",
  ...row,
});

const byok = (row: Partial<WalletRow>): WalletRow =>
  managed({
    configId: null,
    connectionId: "conn_privy",
    projectId: PRODUCTION,
    environment: "production",
    ...row,
  });

async function insertWallet(row: WalletRow): Promise<void> {
  await client.query(
    `INSERT INTO custody_wallets
       (id, custody_config_id, custody_connection_id, wallet_id, public_key, status,
        organization_id, project_id, provider, environment)
     VALUES ($1, $2, $3, $4, $1, $5, $6, $7, $8, $9)`,
    [
      row.id,
      row.configId,
      row.connectionId,
      row.walletId,
      row.status,
      row.organizationId,
      row.projectId,
      row.provider,
      row.environment,
    ]
  );
}

// The wallets the running image wrote before this migration: no scope columns yet.
async function seedPreMigrationWallets(): Promise<void> {
  await client.query(
    `INSERT INTO custody_configs (id, organization_id, project_id, provider, config_encrypted, status)
     VALUES ('cfg_privy', $1, $2, 'privy', 'test-only', 'active'),
            ('cfg_privy_archived', $1, $2, 'privy', 'test-only', 'archived'),
            ('cfg_privy_reset', $1, $2, 'privy', 'test-only', 'archived'),
            ('cfg_para_inactive', $1, $2, 'para', 'test-only', 'inactive'),
            ('cfg_local', $1, $2, 'local', 'test-only', 'active')`,
    [ORG, SANDBOX]
  );
  await seedStoredProviderCredential(client, {
    id: "pcred_privy",
    label: "Privy",
    organizationId: ORG,
    projectId: PRODUCTION,
    userId: "user_0251",
    provider: "privy",
  });
  await client.query(
    `INSERT INTO custody_connections
       (id, organization_id, project_id, provider, scope, provider_credential_id,
        provider_credential_scope_key, status)
     VALUES ('conn_privy', $1, $2, 'privy', 'project', 'pcred_privy', $2, 'pending')`,
    [ORG, PRODUCTION]
  );
  await client.query(
    `INSERT INTO custody_wallets (id, custody_config_id, custody_connection_id, wallet_id, public_key, status)
     VALUES ('cw_live', 'cfg_privy', NULL, 'wal_live', 'cw_live', 'active'),
            ('cw_archived_config', 'cfg_privy_archived', NULL, 'wal_live', 'cw_archived_config', 'active'),
            ('cw_inactive_config', 'cfg_para_inactive', NULL, 'wal_para', 'cw_inactive_config', 'active'),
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
  await seedOrgProject(client, "0251");
  await seedOrgProject(client, "0251_other");
  await seedPreMigrationWallets();
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0251 custody wallet scope", () => {
  it("fills every wallet's scope and deactivates Managed wallets that can no longer sign", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query(
      `SELECT id, organization_id, project_id, provider, environment, status
         FROM custody_wallets ORDER BY id`
    );
    expect(rows).toEqual([
      {
        id: "cw_archived_config",
        organization_id: ORG,
        project_id: SANDBOX,
        provider: "privy",
        environment: "sandbox",
        status: "inactive",
      },
      {
        id: "cw_byok",
        organization_id: ORG,
        project_id: PRODUCTION,
        provider: "privy",
        environment: "production",
        status: "active",
      },
      {
        id: "cw_inactive_config",
        organization_id: ORG,
        project_id: SANDBOX,
        provider: "para",
        environment: "sandbox",
        status: "inactive",
      },
      {
        id: "cw_live",
        organization_id: ORG,
        project_id: SANDBOX,
        provider: "privy",
        environment: "sandbox",
        status: "active",
      },
      {
        id: "cw_local",
        organization_id: ORG,
        project_id: SANDBOX,
        provider: "local",
        environment: "sandbox",
        status: "inactive",
      },
    ]);
  });

  describe("on the migrated schema", () => {
    beforeEach(async () => {
      await client.query(migrationSql);
    });

    it.each([
      {
        name: "an organization other than its project's",
        row: managed({ organizationId: OTHER_ORG }),
        code: FK_VIOLATION,
        constraint: "custody_wallets_project_organization_fkey",
      },
      {
        name: "a Managed wallet in a Production project",
        row: managed({ projectId: PRODUCTION, environment: "production" }),
        code: CHECK_VIOLATION,
        constraint: "custody_wallets_managed_sandbox_check",
      },
      {
        name: "an environment other than its project's",
        row: byok({ environment: "sandbox" }),
        code: FK_VIOLATION,
        constraint: "custody_wallets_project_environment_fkey",
      },
      {
        name: "a BYOK wallet in another project than its Connection",
        row: byok({ projectId: SANDBOX, environment: "sandbox" }),
        code: FK_VIOLATION,
        constraint: "custody_wallets_connection_scope_fkey",
      },
      {
        name: "a BYOK wallet naming another provider than its Connection",
        row: byok({ provider: "fireblocks" }),
        code: FK_VIOLATION,
        constraint: "custody_wallets_connection_scope_fkey",
      },
      {
        name: "a second active Managed wallet for the same provider wallet",
        row: managed({ configId: "cfg_privy_reset", walletId: "wal_live" }),
        code: UNIQUE_VIOLATION,
        constraint: "custody_wallets_managed_active_wallet_key",
      },
    ])("refuses $name", async ({ row, code, constraint }) => {
      await expectSqlstate(client, () => insertWallet(row), code, constraint);
    });

    it("fills the scope of a wallet inserted without one from its config or Connection", async () => {
      const unscoped = { organizationId: null, projectId: null, provider: null, environment: null };
      await insertWallet(managed({ id: "cw_unscoped_managed", ...unscoped }));
      await insertWallet(byok({ id: "cw_unscoped_byok", ...unscoped }));

      const { rows } = await client.query(
        `SELECT id, organization_id, project_id, provider, environment
           FROM custody_wallets WHERE id LIKE 'cw_unscoped_%' ORDER BY id`
      );
      expect(rows).toEqual([
        {
          id: "cw_unscoped_byok",
          organization_id: ORG,
          project_id: PRODUCTION,
          provider: "privy",
          environment: "production",
        },
        {
          id: "cw_unscoped_managed",
          organization_id: ORG,
          project_id: SANDBOX,
          provider: "privy",
          environment: "sandbox",
        },
      ]);
    });

    it("deletes a project's wallets with the project", async () => {
      // The config's own cascade goes with the config table; drop it so only the
      // wallet's project keys decide.
      await client.query(
        "ALTER TABLE custody_wallets DROP CONSTRAINT custody_wallets_custody_config_id_fkey"
      );

      await client.query("DELETE FROM projects WHERE id = $1", [SANDBOX]);

      const { rows } = await client.query("SELECT id FROM custody_wallets ORDER BY id");
      expect(rows).toEqual([{ id: "cw_byok" }]);
    });

    it("refuses to change the environment of a project that holds wallets", async () => {
      await client.query("UPDATE projects SET status = 'archived' WHERE id = $1", [SANDBOX]);

      await expectSqlstate(
        client,
        () =>
          client.query("UPDATE projects SET environment = 'sandbox' WHERE id = $1", [PRODUCTION]),
        FK_VIOLATION,
        "custody_wallets_project_environment_fkey"
      );
    });
  });
});
