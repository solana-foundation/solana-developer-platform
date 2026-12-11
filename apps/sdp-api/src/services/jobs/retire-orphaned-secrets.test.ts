import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { insertSecretRetirement } from "@/db/repositories/secret-retirement.repository.postgres";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { env as baseEnv } from "@/test/helpers/env";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { retireOrphanedSecrets } from "./retire-orphaned-secrets";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test-project" };
const SECRET_REF = "projects/sdp-test-project/secrets/sdp-provider-credentials-cred_orphan";
const NOW = new Date("2026-12-09T00:00:00.000Z");

let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;

async function queue(secretVersionRef: string) {
  await insertSecretRetirement(getDb(env), {
    organizationId: "org_orphaned_secrets",
    sourceId: "cred_orphan",
    storageBackend: "gcp_secret_manager",
    secretRef: SECRET_REF,
    secretVersionRef,
    error: "destroy failed at request time",
    nextAttemptAt: "2026-12-08T00:00:00.000Z",
  });
}

function queued() {
  return getDb(env).queryMany<{
    secret_version_ref: string;
    attempt_count: number;
    last_error: string | null;
    next_attempt_at: string;
  }>(
    "SELECT secret_version_ref, attempt_count, last_error, next_attempt_at FROM secret_retirements"
  );
}

beforeEach(async () => {
  vi.restoreAllMocks();
  safeProxy = stubSafeProxyCredentials();
  await seedTestDatabase(env);
});

describe("retireOrphanedSecrets", () => {
  it("counts a version Safe Proxy no longer holds as retired and stops retrying it", async () => {
    await queue(`${SECRET_REF}/versions/1`);

    expect(await retireOrphanedSecrets(env, NOW)).toEqual({ retired: 1, failed: 0 });
    expect(safeProxy.spies.destroy.mock.calls).toEqual([[env, `${SECRET_REF}/versions/1`]]);
    expect(await queued()).toEqual([]);
  });

  it("keeps a version queued with its failure and a backed-off next attempt when Safe Proxy cannot destroy it", async () => {
    const versionRef = safeProxy.seedVersion(SECRET_REF);
    await queue(versionRef);
    safeProxy.spies.destroy.mockRejectedValueOnce(
      new CredentialSecretStoreError(
        "Safe Proxy refused the credential request (503)",
        "UPSTREAM_ERROR"
      )
    );

    expect(await retireOrphanedSecrets(env, NOW)).toEqual({ retired: 0, failed: 1 });
    expect(await queued()).toEqual([
      {
        secret_version_ref: `${SECRET_REF}/versions/1`,
        attempt_count: 1,
        last_error: "Safe Proxy refused the credential request (503)",
        next_attempt_at: "2026-12-09T00:10:00.000Z",
      },
    ]);
    expect(safeProxy.liveVersions(SECRET_REF)).toEqual([`${SECRET_REF}/versions/1`]);
  });
});
