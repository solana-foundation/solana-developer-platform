import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  CHECK_VIOLATION,
  expectSqlstate,
  MIGRATIONS_DIR,
  openDatabaseBefore,
  seedOrgProject,
  seedStoredProviderCredential,
} from "@/test/helpers/migration-db";

const first = "0302_credential_secret_references.sql";
const preflight = readFileSync(
  path.join(MIGRATIONS_DIR, "../preflight/0302_credential_projects.sql"),
  "utf8"
);
const add = readFileSync(path.join(MIGRATIONS_DIR, first), "utf8");
const validate = readFileSync(
  path.join(MIGRATIONS_DIR, "0303_validate_credential_secret_references.sql"),
  "utf8"
);
const drop = readFileSync(
  path.join(MIGRATIONS_DIR, "0304_drop_credential_storage_backend.sql"),
  "utf8"
);
let client: Client;

beforeAll(async () => {
  client = await openDatabaseBefore(first);
});

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
  await seedOrgProject(client, "0302");
  await client.query(`
    INSERT INTO provider_credentials
      (id, organization_id, project_id, provider, label, scope, source, credential_fingerprint,
       secret_ref, secret_version_ref, status)
    VALUES ('cred', 'org_0302', 'proj_0302', 'privy', 'Example', 'project', 'stored', 'sha256:cred',
            'projects/example/secrets/cred', 'projects/123/secrets/cred/versions/1', 'active');
    INSERT INTO secret_retirements (id, organization_id, secret_ref, secret_version_ref)
    VALUES ('ticket', 'org_0302', 'projects/example/secrets/old', 'projects/example/secrets/old/versions/2');
  `);
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

it("stops before dropping a legacy payload or reinterpreting a retirement", async () => {
  await seedStoredProviderCredential(client, {
    id: "legacy",
    label: "Legacy",
    projectId: "proj_0302",
    organizationId: "org_0302",
    userId: "user_0302",
    provider: "helius_rings",
  });
  await client.query("UPDATE secret_retirements SET storage_backend = 'other'");
  await client.query(add);
  await expectSqlstate(
    client,
    () => client.query(validate),
    CHECK_VIOLATION,
    "provider_credentials_secret_reference_check"
  );
  expect(
    (
      await client.query(
        "SELECT encrypted_secret_payload FROM provider_credentials WHERE id = 'legacy'"
      )
    ).rows
  ).toEqual([{ encrypted_secret_payload: "test-only" }]);
  await client.query("DELETE FROM provider_credentials WHERE id = 'legacy'");
  await expectSqlstate(
    client,
    () => client.query(validate),
    CHECK_VIOLATION,
    "secret_retirements_backend_check"
  );
});

for (const { table, secret, beforeDrop, afterDrop } of [
  {
    table: "provider_credentials",
    secret: "cred",
    beforeDrop: "provider_credentials_secret_reference_check",
    afterDrop: "provider_credentials_secret_location_check",
  },
  {
    table: "secret_retirements",
    secret: "old",
    beforeDrop: "secret_retirements_reference_check",
    afterDrop: "secret_retirements_reference_check",
  },
]) {
  function setProjects(parent: string, version: string) {
    return client.query(`UPDATE ${table} SET secret_ref = $1, secret_version_ref = $2`, [
      `projects/${parent}/secrets/${secret}`,
      `projects/${version}/secrets/${secret}/versions/1`,
    ]);
  }

  it.each([
    ["example", "another"],
    ["123", "456"],
  ])(
    `${table} rejects projects %s and %s on existing rows and new writes`,
    async (parent, version) => {
      await setProjects(parent, version);
      await client.query(add);
      await expectSqlstate(client, () => client.query(validate), CHECK_VIOLATION, beforeDrop);
      await setProjects(parent, parent);
      await client.query(validate);
      await expectSqlstate(client, () => setProjects(parent, version), CHECK_VIOLATION, beforeDrop);
      await client.query(drop);
      await expectSqlstate(client, () => setProjects(parent, version), CHECK_VIOLATION, afterDrop);
    }
  );

  it(`checks both spellings in ${table} against the rollout project`, async () => {
    await client.query(
      "SET LOCAL sdp.project_id = 'example'; SET LOCAL sdp.project_number = '123'"
    );
    await setProjects("123", "example");
    await client.query(preflight);
    await setProjects("example", "456");
    await expectSqlstate(client, () => client.query(preflight), CHECK_VIOLATION);
    await setProjects("another", "123");
    await expectSqlstate(client, () => client.query(preflight), CHECK_VIOLATION);
  });

  it(`${table} accepts the ID and number in either order`, async () => {
    await setProjects("123", "example");
    await client.query(add);
    await client.query(validate);
    await client.query(drop);
    await setProjects("example", "123");
  });
}

it("preserves references and closes the gap between validation and the column drops", async () => {
  await client.query(add);
  await client.query(validate);
  await expectSqlstate(
    client,
    () => client.query("UPDATE secret_retirements SET storage_backend = 'other'"),
    CHECK_VIOLATION,
    "secret_retirements_backend_check"
  );
  await client.query(drop);
  const columns = await client.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('provider_credentials', 'secret_retirements')
      AND column_name IN ('storage_backend', 'encrypted_secret_payload')`);
  expect(columns.rows).toEqual([]);
  const versions = await client.query(`SELECT secret_version_ref FROM provider_credentials
    UNION ALL SELECT secret_version_ref FROM secret_retirements ORDER BY 1`);
  expect(versions.rows).toEqual([
    { secret_version_ref: "projects/123/secrets/cred/versions/1" },
    { secret_version_ref: "projects/example/secrets/old/versions/2" },
  ]);
});

it("keeps stored, runtime and cleanup constraints after the old columns disappear", async () => {
  await client.query(add);
  await client.query(validate);
  await client.query(drop);
  for (const change of [
    "secret_ref = NULL",
    "status = 'deactivated', deactivated_at = sdp_iso_now(), secret_ref = NULL, secret_version_ref = NULL",
    "source = 'runtime'",
    "secret_version_ref = NULL",
    "status = 'pending', secret_version_ref = NULL",
    "secret_version_ref = 'projects/example/secrets/other/versions/1'",
    "secret_version_ref = 'projects/example/secrets/cred/versions/latest'",
  ]) {
    await expectSqlstate(
      client,
      () => client.query(`UPDATE provider_credentials SET ${change}`),
      CHECK_VIOLATION,
      "provider_credentials_secret_location_check"
    );
  }
  for (const [change, check] of [
    ["secret_cleanup_next_attempt_at = sdp_iso_now()", "schedule"],
    ["secret_cleanup_absent_since = sdp_iso_now()", "absence"],
    ["secret_cleanup_outcome = 'confirmed_destroyed'", "outcome"],
  ] as const) {
    await expectSqlstate(
      client,
      () => client.query(`UPDATE provider_credentials SET ${change}`),
      CHECK_VIOLATION,
      `provider_credentials_cleanup_${check}_check`
    );
  }
  await client.query(
    "UPDATE provider_credentials SET source = 'runtime', secret_ref = NULL, secret_version_ref = NULL"
  );
  await expectSqlstate(
    client,
    () => client.query("UPDATE secret_retirements SET secret_version_ref = 'invalid'"),
    CHECK_VIOLATION,
    "secret_retirements_reference_check"
  );
});
