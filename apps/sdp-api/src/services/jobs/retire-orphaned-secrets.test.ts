import { beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import {
  createPostgresSecretRetirementsRepository,
  insertSecretRetirement,
} from "@/db/repositories/secret-retirement.repository.postgres";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { env as baseEnv } from "@/test/helpers/env";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { retireOrphanedSecrets } from "./retire-orphaned-secrets";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test-project" };
const SECRET_REF = "projects/sdp-test-project/secrets/sdp-provider-credentials-cred_orphan";
const NOW = new Date("2026-12-09T00:00:00.000Z");

let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;

async function queue(secretVersionRef: string, nextAttemptAt = "2026-12-08T00:00:00.000Z") {
  await insertSecretRetirement(getDb(env), {
    organizationId: "org_orphaned_secrets",
    sourceId: "cred_orphan",
    secretRef: SECRET_REF,
    secretVersionRef,
    error: "destroy failed at request time",
    nextAttemptAt,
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
  it("retires mixed UTC deadlines in instant order and keeps future or unreadable tickets", async () => {
    const older = safeProxy.seedVersion(SECRET_REF);
    const atCutoff = safeProxy.seedVersion(SECRET_REF);
    const future = safeProxy.seedVersion(SECRET_REF);
    const unreadable = safeProxy.seedVersion(SECRET_REF);
    await queue(older, "2026-12-09T00:59:59.999+01:00");
    await queue(atCutoff, "2026-12-09 00:00:00");
    await queue(future, "2026-12-09 00:00:00.001");
    await queue(unreadable, "unreadable");

    expect(await retireOrphanedSecrets(env, NOW)).toEqual({ retired: 2, failed: 0 });
    expect(safeProxy.destroyed).toEqual([older, atCutoff]);
    expect(await queued()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ secret_version_ref: future, attempt_count: 0 }),
        expect.objectContaining({ secret_version_ref: unreadable, attempt_count: 0 }),
      ])
    );
    expect(await queued()).toHaveLength(2);
  });

  it("rechecks the due cutoff when a listed ticket is postponed before its claim", async () => {
    const versionRef = safeProxy.seedVersion(SECRET_REF);
    await queue(versionRef, "2026-12-09T01:00:00+01:00");
    const db = getDb(env);
    const repo = createPostgresSecretRetirementsRepository(db);
    const dueBefore = NOW.toISOString();
    const [listed] = await db.transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      return createPostgresSecretRetirementsRepository(
        asTransactionalClient(tx)
      ).listDueRetirements({ dueBefore, limit: 25 });
    });
    if (!listed) throw new Error("Expected the due queue ticket");

    // An upsert from another request can postpone the same ticket without
    // incrementing its attempt count.
    await queue(versionRef, "2026-12-09 00:00:00.001");
    expect(
      await repo.claimRetirement({
        id: listed.id,
        expectedAttemptCount: listed.attempt_count,
        dueBefore,
        nextAttemptAt: "2026-12-09T00:10:00.000Z",
      })
    ).toBe(false);
    expect(await queued()).toEqual([
      expect.objectContaining({ attempt_count: 0, next_attempt_at: "2026-12-09 00:00:00.001" }),
    ]);
  });

  it("counts a version Safe Proxy no longer holds as retired and stops retrying it", async () => {
    await queue(`${SECRET_REF}/versions/1`);

    expect(await retireOrphanedSecrets(env, NOW)).toEqual({ retired: 1, failed: 0 });
    expect(safeProxy.spies.destroy.mock.calls).toEqual([
      [env, `${SECRET_REF}/versions/1`, { organizationId: "org_orphaned_secrets" }],
    ]);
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
