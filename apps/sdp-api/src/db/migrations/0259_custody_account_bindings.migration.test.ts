import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
  seedStoredProviderCredential,
} from "@/test/helpers/migration-db";

const migrationFile = "0259_custody_account_bindings.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const ORG = "org_0259";
const PROJECT = "proj_0259";
const VAULT_CHECK = "custody_connections_fireblocks_vault_check";
let client: Client;

/** A credential of `provider` recording `displayMetadata`, with one pending Connection over it. */
async function seedConnection(
  id: string,
  provider: "privy" | "fireblocks",
  displayMetadata: Record<string, string>
): Promise<void> {
  await seedStoredProviderCredential(client, {
    id: `pcred_${id}`,
    label: id,
    organizationId: ORG,
    projectId: PROJECT,
    userId: "user_0259",
    provider,
  });
  await client.query("UPDATE provider_credentials SET display_metadata = $1 WHERE id = $2", [
    JSON.stringify(displayMetadata),
    `pcred_${id}`,
  ]);
  await client.query(
    `INSERT INTO custody_connections
       (id, organization_id, project_id, provider, scope, provider_credential_id,
        provider_credential_scope_key, status)
     VALUES ($1, $2, $3, $4, 'project', $5, $3, 'pending')`,
    [`conn_${id}`, ORG, PROJECT, provider, `pcred_${id}`]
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
  await seedOrgProject(client, "0259");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("0259 custody account bindings", () => {
  it("fills each Fireblocks Connection's vault from its credential's recorded primary vault", async () => {
    await seedConnection("fireblocks", "fireblocks", { primaryVaultId: "7", apiKeySuffix: "abcd" });
    await seedConnection("privy", "privy", { appIdSuffix: "wxyz" });

    await client.query(migrationSql);

    const { rows } = await client.query({
      text: "SELECT id, fireblocks_vault_account_id FROM custody_connections ORDER BY id",
      rowMode: "array",
    });
    expect(rows).toEqual([
      ["conn_fireblocks", "7"],
      ["conn_privy", null],
    ]);
  });

  it("fails on a Fireblocks Connection whose credential recorded no vault", async () => {
    await seedConnection("fireblocks", "fireblocks", { apiKeySuffix: "abcd" });

    await expectSqlstate(client, () => client.query(migrationSql), CHECK_VIOLATION, VAULT_CHECK);
  });

  it("refuses a vault on a Connection that is not Fireblocks", async () => {
    await seedConnection("privy", "privy", { appIdSuffix: "wxyz" });
    await client.query(migrationSql);

    await expectSqlstate(
      client,
      () =>
        client.query(
          "UPDATE custody_connections SET fireblocks_vault_account_id = '7' WHERE id = 'conn_privy'"
        ),
      CHECK_VIOLATION,
      VAULT_CHECK
    );
  });
});
