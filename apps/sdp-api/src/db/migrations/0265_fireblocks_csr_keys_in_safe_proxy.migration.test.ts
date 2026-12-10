import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
  UNIQUE_VIOLATION,
} from "@/test/helpers/migration-db";

const migrationFile = "0265_fireblocks_csr_keys_in_safe_proxy.sql";
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8");
const KEY_CREDENTIAL = "pcred_6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10";
let client: Client;

beforeAll(async () => {
  client = await openDatabaseBefore(migrationFile);
}, 60_000);

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  await seedOrgProject(client, "0265");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

async function seedLegacyCsr(id: string): Promise<void> {
  await client.query(
    `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, encrypted_private_key,
        created_by, expires_at)
     VALUES ($1, 'org_0265', 'proj_0265', $1, 'csr-pem', 'v2.key', 'user_0265',
             '2999-01-01T00:00:00.000Z')`,
    [id]
  );
}

function insertKeyedCsr(id: string, providerCredentialId: string) {
  return client.query(
    `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, provider_credential_id,
        key_version_ref, created_by, expires_at)
     VALUES ($1, 'org_0265', 'proj_0265', $1, 'csr-pem', $2, $3, 'user_0265',
             '2999-01-01T00:00:00.000Z')`,
    [id, providerCredentialId, `projects/sdp-test/secrets/sdp-${providerCredentialId}/versions/1`]
  );
}

describe("0265 Fireblocks CSR keys in Safe Proxy", () => {
  it("keeps every earlier CSR row, naming no key, and lets one CSR name each key credential", async () => {
    await seedLegacyCsr("fbcsr_legacy_a");
    await seedLegacyCsr("fbcsr_legacy_b");

    await client.query(migrationSql);

    expect(
      (
        await client.query(
          `SELECT id, status, encrypted_private_key, provider_credential_id, key_version_ref
           FROM fireblocks_csr_requests ORDER BY id`
        )
      ).rows
    ).toEqual([
      {
        id: "fbcsr_legacy_a",
        status: "active",
        encrypted_private_key: "v2.key",
        provider_credential_id: null,
        key_version_ref: null,
      },
      {
        id: "fbcsr_legacy_b",
        status: "active",
        encrypted_private_key: "v2.key",
        provider_credential_id: null,
        key_version_ref: null,
      },
    ]);
    await insertKeyedCsr("fbcsr_keyed", KEY_CREDENTIAL);
    await expectSqlstate(
      client,
      () => insertKeyedCsr("fbcsr_same_key", KEY_CREDENTIAL),
      UNIQUE_VIOLATION,
      "idx_fireblocks_csr_provider_credential"
    );
  });

  it("accepts a CSR reserved as generating before it has a CSR or a key version", async () => {
    await client.query(migrationSql);

    await client.query(
      `INSERT INTO fireblocks_csr_requests
         (id, status, organization_id, project_id, idempotency_key, provider_credential_id,
          created_by, expires_at)
       VALUES ('fbcsr_generating', 'generating', 'org_0265', 'proj_0265', 'fbcsr_generating', $1,
               'user_0265', '2999-01-01T00:00:00.000Z')`,
      [KEY_CREDENTIAL]
    );

    expect(
      (await client.query("SELECT status, csr_pem, key_version_ref FROM fireblocks_csr_requests"))
        .rows
    ).toEqual([{ status: "generating", csr_pem: null, key_version_ref: null }]);
  });
});
