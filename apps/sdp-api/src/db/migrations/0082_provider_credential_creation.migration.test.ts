import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { testCredentialFingerprint } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";

describe("0082 Provider Credential creation", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await getDb(env).execute(
      `INSERT INTO organizations (id, name, slug, tier, status)
       VALUES ('org_creation', 'Creation', 'creation', 'enterprise', 'active')`
    );
    await getDb(env).execute(
      "INSERT INTO users (id, email) VALUES ('usr_creation', 'creation@example.test')"
    );
    await seedDefaultProjects(getDb(env), {
      organizationId: "org_creation",
      createdBy: "usr_creation",
      members: [],
      ids: { sandbox: "prj_creation", production: "prj_creation_production" },
    });
  });

  it("reserves a GCP location before a version exists, then retains abandoned root cleanup", async () => {
    await getDb(env).execute(
      `INSERT INTO provider_credentials (
         id, organization_id, project_id, provider, label, scope, source, storage_backend,
         secret_ref, credential_fingerprint, status
       ) VALUES (
         'pcred_creation', 'org_creation', 'prj_creation', 'privy', 'Privy', 'project', 'stored',
         'gcp_secret_manager', 'projects/p/secrets/sdp-provider-credentials-pcred_creation', ?,
         'creating'
       )`,
      [testCredentialFingerprint("privy", "pcred_creation")]
    );
    await expect(
      getDb(env).execute(
        `UPDATE provider_credentials
         SET status = 'deactivated', deactivated_at = sdp_iso_now(),
             last_failure_code = 'secret_creation_abandoned',
             secret_retention_expires_at = sdp_iso_now()
         WHERE id = 'pcred_creation'`
      )
    ).resolves.toBe(1);
  });

  it("permits deactivated GCP root cleanup after the 0085 expansion", async () => {
    await expect(
      getDb(env).execute(
        `INSERT INTO provider_credentials (
           id, organization_id, project_id, provider, label, scope, source, storage_backend,
           secret_ref, status, deactivated_at, secret_retention_expires_at
         ) VALUES (
           'pcred_unrelated', 'org_creation', 'prj_creation', 'privy', 'Privy', 'project', 'stored',
           'gcp_secret_manager', 'projects/p/secrets/unrelated',
           'deactivated', sdp_iso_now(), sdp_iso_now()
         )`
      )
    ).resolves.toBe(1);
  });

  it.each([
    "storage_backend = 'encrypted_db', secret_ref = NULL, encrypted_secret_payload = 'v2.payload'",
    "source = 'runtime', storage_backend = 'runtime_env', secret_ref = NULL",
    "secret_version_ref = 'projects/p/secrets/creation/versions/7'",
  ])("restricts creating to a stored GCP location without a version: %s", async (change) => {
    await getDb(env).execute(
      `INSERT INTO provider_credentials (
         id, organization_id, project_id, provider, label, scope, source, storage_backend,
         secret_ref, credential_fingerprint, status
       ) VALUES ('pcred_creating_constraint', 'org_creation', 'prj_creation', 'privy', 'Privy',
         'project', 'stored', 'gcp_secret_manager', 'projects/p/secrets/creation', ?, 'creating')`,
      [testCredentialFingerprint("privy", "pcred_creating_constraint")]
    );
    await expect(
      getDb(env).execute(
        `UPDATE provider_credentials SET ${change} WHERE id = 'pcred_creating_constraint'`
      )
    ).rejects.toThrow(/provider_credentials_creating_location_check/);
  });
});
