import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  ByokCustodyProvider,
  CustodyConnectionLifecycle,
  CustodyWalletStatus,
  ProviderCredentialStatus,
} from "@sdp/types/custody";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { credentialDisplayMetadata } from "@/services/custody/byok-credential";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
  seedStoredProviderCredential,
} from "@/test/helpers/migration-db";

const migrationFile = "0263_deactivate_unfingerprinted_credentials.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const ORG = "org_0263";
const SANDBOX = "proj_0263";
const PRODUCTION = "proj_0263_production";
const FINGERPRINT_CHECK = "provider_credentials_credential_fingerprint_check";
const VAULT_CHECK = "custody_connections_fireblocks_vault_check";
/** A rollback window still open when the migration runs. */
const OPEN_WINDOW = "2999-01-01T00:00:00.000Z";
let client: Client;

/** A credential held in Secret Manager; a `creating` one has no version yet. */
async function seedSecretManagerCredential(
  id: string,
  provider: ByokCustodyProvider,
  status: Extract<ProviderCredentialStatus, "creating" | "pending">,
  projectId: string
): Promise<void> {
  await client.query(
    `INSERT INTO provider_credentials (
       id, organization_id, project_id, provider, label, scope, source, storage_backend,
       secret_ref, secret_version_ref, status, created_by
     ) VALUES ($1, $2, $3, $4, $1, 'project', 'stored', 'gcp_secret_manager',
               $5, $6, $7, 'user_0263')`,
    [
      id,
      ORG,
      projectId,
      provider,
      `projects/p/secrets/${id}`,
      status === "creating" ? null : `projects/p/secrets/${id}/versions/1`,
      status,
    ]
  );
}

async function seedStored(
  id: string,
  provider: ByokCustodyProvider | "helius_rings",
  projectId: string
): Promise<void> {
  await seedStoredProviderCredential(client, {
    id,
    label: id,
    organizationId: ORG,
    projectId,
    userId: "user_0263",
    provider,
  });
}

/** A Connection over `credentialId` in `status`, with what that status requires. */
async function seedConnection(
  id: string,
  credentialId: string,
  provider: ByokCustodyProvider,
  projectId: string,
  status: CustodyConnectionLifecycle,
  accountFingerprint: string | null
): Promise<void> {
  await client.query(
    `INSERT INTO custody_connections (
       id, organization_id, project_id, provider, scope, provider_credential_id,
       provider_credential_scope_key, fireblocks_vault_account_id, status,
       provider_account_fingerprint, last_check_status, last_check_at, activated_at
     ) VALUES ($1, $2, $3, $4, 'project', $5, $3, $6, $7, $8,
               CASE $7 WHEN 'checking' THEN 'running' WHEN 'active' THEN 'success'
                       WHEN 'failed' THEN 'failed' END,
               CASE WHEN $7 IN ('checking', 'active', 'failed') THEN sdp_iso_now() END,
               CASE WHEN $7 = 'active' THEN sdp_iso_now() END)`,
    [
      id,
      ORG,
      projectId,
      provider,
      credentialId,
      provider === "fireblocks" ? "7" : null,
      status,
      accountFingerprint,
    ]
  );
}

/** Records `metadata` on a credential, as its setup did. */
async function setDisplayMetadata(
  credentialId: string,
  metadata: ReturnType<typeof credentialDisplayMetadata>
) {
  await client.query("UPDATE provider_credentials SET display_metadata = $1 WHERE id = $2", [
    JSON.stringify(metadata),
    credentialId,
  ]);
}

async function setCredentialStatus(credentialId: string, status: ProviderCredentialStatus) {
  await client.query("UPDATE provider_credentials SET status = $1 WHERE id = $2", [
    status,
    credentialId,
  ]);
}

async function clearVault(connectionId: string) {
  await client.query(
    "UPDATE custody_connections SET fireblocks_vault_account_id = NULL WHERE id = $1",
    [connectionId]
  );
}

async function seedWallet(id: string, connectionId: string, status: CustodyWalletStatus) {
  await client.query(
    `INSERT INTO custody_wallets
       (id, custody_connection_id, wallet_id, public_key, status,
        organization_id, project_id, provider, environment)
     SELECT $1, connection.id, $1, $1, $3, connection.organization_id, connection.project_id,
            connection.provider, project.environment
       FROM custody_connections connection
       JOIN projects project ON project.id = connection.project_id
      WHERE connection.id = $2`,
    [id, connectionId, status]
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
  await seedOrgProject(client, "0263");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0263 deactivate unfingerprinted credentials", () => {
  beforeEach(async () => {
    await seedStored("pcred_privy_active", "privy", SANDBOX);
    await seedConnection(
      "conn_privy_pending",
      "pcred_privy_active",
      "privy",
      SANDBOX,
      "pending",
      null
    );
    await seedConnection(
      "conn_privy_active",
      "pcred_privy_active",
      "privy",
      SANDBOX,
      "active",
      null
    );
    await seedWallet("cw_inactive", "conn_privy_active", "inactive");
    await seedSecretManagerCredential("pcred_fireblocks_pending", "fireblocks", "pending", SANDBOX);
    await seedConnection(
      "conn_fireblocks_checking",
      "pcred_fireblocks_pending",
      "fireblocks",
      SANDBOX,
      "checking",
      null
    );
    await seedSecretManagerCredential("pcred_privy_creating", "privy", "creating", PRODUCTION);
    await seedStored("pcred_privy_fingerprinted", "privy", PRODUCTION);
    await client.query(
      "UPDATE provider_credentials SET credential_fingerprint = 'sha256:app' WHERE id = $1",
      ["pcred_privy_fingerprinted"]
    );
    await seedConnection(
      "conn_privy_fingerprinted",
      "pcred_privy_fingerprinted",
      "privy",
      PRODUCTION,
      "pending",
      null
    );
    await seedStored("pcred_privy_failed_validation", "privy", PRODUCTION);
    await setCredentialStatus("pcred_privy_failed_validation", "failed_validation");
    await seedStored("pcred_privy_retired", "privy", PRODUCTION);
    await setCredentialStatus("pcred_privy_retired", "retired");
    await seedStored("pcred_rings", "helius_rings", PRODUCTION);
  });

  it("deactivates live Privy and Fireblocks credentials without a fingerprint, and their Connections, as the API does", async () => {
    await client.query(migrationSql);

    const credentials = await client.query({
      text: `SELECT id, status, last_failure_code, encrypted_secret_payload IS NULL,
                    secret_retention_expires_at IS NOT NULL, deactivated_at IS NOT NULL
               FROM provider_credentials ORDER BY id`,
      rowMode: "array",
    });
    expect(credentials.rows).toEqual([
      ["pcred_fireblocks_pending", "deactivated", null, true, true, true],
      ["pcred_privy_active", "deactivated", null, true, false, true],
      ["pcred_privy_creating", "deactivated", "secret_creation_abandoned", true, true, true],
      ["pcred_privy_failed_validation", "failed_validation", null, false, false, false],
      ["pcred_privy_fingerprinted", "active", null, false, false, false],
      ["pcred_privy_retired", "retired", null, false, false, false],
      ["pcred_rings", "active", null, false, false, false],
    ]);
    const connections = await client.query({
      text: `SELECT id, status, last_check_status, last_check_failure_code,
                    deactivated_at IS NOT NULL
               FROM custody_connections ORDER BY id`,
      rowMode: "array",
    });
    expect(connections.rows).toEqual([
      [
        "conn_fireblocks_checking",
        "deactivated",
        "retry_unknown",
        "provider_response_unknown",
        true,
      ],
      ["conn_privy_active", "deactivated", "success", null, true],
      ["conn_privy_fingerprinted", "pending", null, null, false],
      ["conn_privy_pending", "deactivated", null, null, true],
    ]);
  });

  it("leaves wallet rows as they are", async () => {
    await client.query(migrationSql);

    const { rows } = await client.query({
      text: "SELECT id, custody_connection_id, status FROM custody_wallets",
      rowMode: "array",
    });
    expect(rows).toEqual([["cw_inactive", "conn_privy_active", "inactive"]]);
  });

  it("fills a Fireblocks Connection still without a vault from its credential, keeping one already set", async () => {
    await setDisplayMetadata("pcred_fireblocks_pending", { primaryVaultId: "8" });
    await seedStored("pcred_fireblocks_fingerprinted", "fireblocks", PRODUCTION);
    await client.query(
      "UPDATE provider_credentials SET credential_fingerprint = 'sha256:api-user' WHERE id = $1",
      ["pcred_fireblocks_fingerprinted"]
    );
    await setDisplayMetadata("pcred_fireblocks_fingerprinted", { primaryVaultId: "9" });
    await seedConnection(
      "conn_fireblocks_unfilled",
      "pcred_fireblocks_fingerprinted",
      "fireblocks",
      PRODUCTION,
      "pending",
      null
    );
    await clearVault("conn_fireblocks_unfilled");

    await client.query(migrationSql);

    const { rows } = await client.query({
      text: "SELECT id, fireblocks_vault_account_id FROM custody_connections ORDER BY id",
      rowMode: "array",
    });
    expect(rows).toEqual([
      ["conn_fireblocks_checking", "7"],
      ["conn_fireblocks_unfilled", "9"],
      ["conn_privy_active", null],
      ["conn_privy_fingerprinted", null],
      ["conn_privy_pending", null],
    ]);
  });

  it("ends the rollback window of a retired credential without a fingerprint, and only its", async () => {
    await seedStored("pcred_privy_retired_fingerprinted", "privy", PRODUCTION);
    await client.query(
      `UPDATE provider_credentials
          SET status = 'retired', credential_fingerprint = 'sha256:retired-app'
        WHERE id = $1`,
      ["pcred_privy_retired_fingerprinted"]
    );
    await client.query(
      "UPDATE provider_credentials SET secret_retention_expires_at = $1 WHERE id = ANY($2)",
      [OPEN_WINDOW, ["pcred_privy_retired", "pcred_privy_retired_fingerprinted"]]
    );

    await client.query(migrationSql);

    const { rows } = await client.query({
      text: `SELECT id, secret_retention_expires_at = $1, secret_retention_expires_at <= sdp_iso_now()
               FROM provider_credentials
              WHERE id = ANY($2) ORDER BY id`,
      values: [OPEN_WINDOW, ["pcred_privy_retired", "pcred_privy_retired_fingerprinted"]],
      rowMode: "array",
    });
    expect(rows).toEqual([
      ["pcred_privy_retired", false, true],
      ["pcred_privy_retired_fingerprinted", true, false],
    ]);
  });

  it("then refuses a vault on a Connection that is not Fireblocks", async () => {
    await client.query(migrationSql);

    await expectSqlstate(
      client,
      () =>
        client.query(
          "UPDATE custody_connections SET fireblocks_vault_account_id = '7' WHERE id = $1",
          ["conn_privy_fingerprinted"]
        ),
      CHECK_VIOLATION,
      VAULT_CHECK
    );
  });

  it("then requires a fingerprint on a live Privy or Fireblocks credential, and none on another provider's", async () => {
    await client.query(migrationSql);

    await expectSqlstate(
      client,
      () => seedStored("pcred_privy_unfingerprinted", "privy", SANDBOX),
      CHECK_VIOLATION,
      FINGERPRINT_CHECK
    );
    await expectSqlstate(
      client,
      () =>
        client.query(
          "UPDATE provider_credentials SET credential_fingerprint = 'sha256:x' WHERE id = $1",
          ["pcred_rings"]
        ),
      CHECK_VIOLATION,
      FINGERPRINT_CHECK
    );
  });
});

describe("0263 on a Connection the API would refuse to deactivate", () => {
  it.each([
    ["an active Connection with an active wallet", "active", null, "active"],
    ["a failed Connection with an active wallet", "failed", null, "active"],
    ["a pending Connection that reserved a provider account", "pending", "sha256:account", null],
    ["a checking Connection that owns a wallet", "checking", null, "inactive"],
  ] as const)(
    "deactivates %s and leaves its wallet row as it is",
    async (_case, status, accountFingerprint, walletStatus) => {
      await seedStored("pcred_privy_active", "privy", SANDBOX);
      await seedConnection(
        "conn_privy",
        "pcred_privy_active",
        "privy",
        SANDBOX,
        status,
        accountFingerprint
      );
      if (walletStatus) await seedWallet("cw_owned", "conn_privy", walletStatus);

      await client.query(migrationSql);

      const connection = await client.query({
        text: "SELECT status, provider_account_fingerprint FROM custody_connections WHERE id = $1",
        values: ["conn_privy"],
        rowMode: "array",
      });
      expect(connection.rows).toEqual([["deactivated", accountFingerprint]]);
      const wallets = await client.query({
        text: "SELECT id, custody_connection_id, status FROM custody_wallets",
        rowMode: "array",
      });
      expect(wallets.rows).toEqual(walletStatus ? [["cw_owned", "conn_privy", walletStatus]] : []);
    }
  );

  it("deactivates a Fireblocks Connection whose credential recorded no vault, and then requires a vault on one that is not deactivated", async () => {
    await seedStored("pcred_fireblocks_fingerprinted", "fireblocks", SANDBOX);
    await client.query(
      "UPDATE provider_credentials SET credential_fingerprint = 'sha256:api-user' WHERE id = $1",
      ["pcred_fireblocks_fingerprinted"]
    );
    await seedConnection(
      "conn_fireblocks",
      "pcred_fireblocks_fingerprinted",
      "fireblocks",
      SANDBOX,
      "active",
      null
    );
    await clearVault("conn_fireblocks");

    await client.query(migrationSql);

    const { rows } = await client.query({
      text: `SELECT c.status, c.fireblocks_vault_account_id, credential.status
               FROM custody_connections c
               JOIN provider_credentials credential ON credential.id = c.provider_credential_id
              WHERE c.id = $1`,
      values: ["conn_fireblocks"],
      rowMode: "array",
    });
    expect(rows).toEqual([["deactivated", null, "active"]]);
    await seedConnection(
      "conn_fireblocks_next",
      "pcred_fireblocks_fingerprinted",
      "fireblocks",
      SANDBOX,
      "pending",
      null
    );
    await expectSqlstate(
      client,
      () => clearVault("conn_fireblocks_next"),
      CHECK_VIOLATION,
      VAULT_CHECK
    );
  });
});
