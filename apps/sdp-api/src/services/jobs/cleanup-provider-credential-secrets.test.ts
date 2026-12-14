import { PROVIDER_CREDENTIAL_STATUSES } from "@sdp/types/custody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { rootLogger } from "@/runtime/logger";
import { ProviderCredentialStore } from "@/services/stores/provider-credential.store";
import { ProviderCredentialSecretCleanupStore } from "@/services/stores/provider-credential-secret-cleanup.store";
import { env as baseEnv } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { cleanupRetiredProviderCredentialSecrets } from "./cleanup-provider-credential-secrets";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test" };
const secretRefOf = (id: string) => `projects/sdp-test/secrets/sdp-provider-credentials-${id}`;
const versionRefOf = (id: string) => `${secretRefOf(id)}/versions/1`;
const credentialStateSchema = z.object({
  status: z.enum(PROVIDER_CREDENTIAL_STATUSES),
  encrypted_secret_payload: z.string().nullable(),
  secret_retention_expires_at: z.string().nullable(),
});
let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;

const ORGANIZATION_ID = "org_credential_cleanup";
const PROJECT_ID = "prj_credential_cleanup";
const USER_ID = "usr_credential_cleanup";

async function insertCredential(params: {
  id: string;
  status?: "creating" | "pending" | "active" | "failed_validation" | "retired" | "deactivated";
  backend?: "encrypted_db" | "gcp_secret_manager";
  retentionExpiresAt?: string | null;
  rotatedFromId?: string | null;
  createdAt?: string;
}): Promise<void> {
  const backend = params.backend ?? "encrypted_db";
  const status = params.status ?? "retired";
  const gcp = backend === "gcp_secret_manager";
  await getDb(env)
    .prepare(
      `INSERT INTO provider_credentials (
         id, organization_id, project_id, provider, label, scope, source, storage_backend,
         secret_ref, secret_version_ref, encrypted_secret_payload, credential_fingerprint, status,
         rotated_from_provider_credential_id, secret_retention_expires_at,
         deactivated_at, created_by, created_at, secret_next_scan_at
       ) VALUES (
         ?, ?, ?, 'privy', 'Privy', 'project', 'stored', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz
       )`
    )
    .bind(
      params.id,
      ORGANIZATION_ID,
      PROJECT_ID,
      backend,
      gcp ? secretRefOf(params.id) : null,
      gcp && status !== "creating" ? versionRefOf(params.id) : null,
      gcp ? null : "v2.ciphertext",
      `sha256:${params.id}`,
      status,
      params.rotatedFromId ?? null,
      params.retentionExpiresAt ?? null,
      status === "deactivated" ? "2026-09-04T10:00:00.000Z" : null,
      USER_ID,
      params.createdAt ?? new Date().toISOString(),
      gcp ? "2020-01-01T00:00:00.000Z" : null
    )
    .run();
}

async function credentialState(id: string) {
  return credentialStateSchema.parse(
    await getDb(env).queryOne(
      `SELECT status, encrypted_secret_payload, secret_retention_expires_at
       FROM provider_credentials WHERE id = ?`,
      [id]
    )
  );
}

async function makeCleanupDue(id: string): Promise<void> {
  await getDb(env).execute(
    "UPDATE provider_credentials SET secret_next_scan_at = clock_timestamp() - interval '1 second' WHERE id = ?",
    [id]
  );
}

async function insertConnection(id: string, credentialId: string): Promise<void> {
  await getDb(env)
    .prepare(
      `INSERT INTO custody_connections (
         id, organization_id, project_id, provider, scope, provider_credential_id,
         provider_credential_scope_key, status, created_by
       ) VALUES (?, ?, ?, 'privy', 'project', ?, ?, 'pending', ?)`
    )
    .bind(id, ORGANIZATION_ID, PROJECT_ID, credentialId, PROJECT_ID, USER_ID)
    .run();
}

describe("cleanupRetiredProviderCredentialSecrets", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    safeProxy = stubSafeProxyCredentials();
    await seedTestDatabase(env);
    await getDb(env).batch([
      getDb(env)
        .prepare(
          `INSERT INTO organizations (id, name, slug, tier, status)
           VALUES (?, 'Credential cleanup', 'credential-cleanup', 'enterprise', 'active')`
        )
        .bind(ORGANIZATION_ID),
      getDb(env)
        .prepare(
          `INSERT INTO users (id, email, email_verified, status)
           VALUES (?, 'credential-cleanup@example.test', 1, 'active')`
        )
        .bind(USER_ID),
    ]);
    await seedDefaultProjects(getDb(env), {
      organizationId: ORGANIZATION_ID,
      createdBy: USER_ID,
      members: [],
      ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
    });
  });

  it("does not start cleanup when the shared deadline has already expired", async () => {
    const logWarning = vi.spyOn(rootLogger, "warn").mockImplementation(() => rootLogger);
    await insertCredential({
      id: "pcred_no_budget",
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await expect(
      cleanupRetiredProviderCredentialSecrets(env, {
        deadlineMs: performance.now() - 1,
      })
    ).resolves.toMatchObject({ cleaned: 0, deadlineReached: true });
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
    expect(logWarning).not.toHaveBeenCalled();
    expect((await credentialState("pcred_no_budget")).secret_retention_expires_at).not.toBeNull();
  });

  it("keeps unreadable retention deadlines while cleaning valid encrypted and GCP credentials", async () => {
    const expiredGcp = "pcred_valid_legacy_gcp";
    const expiredDb = "pcred_valid_legacy_db";
    const unknownGcp = "pcred_unknown_gcp";
    const unknownDb = "pcred_unknown_db";
    await insertCredential({
      id: expiredGcp,
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01 00:00:00",
    });
    await insertCredential({ id: expiredDb, retentionExpiresAt: "2020-01-01T01:00:00+01:00" });
    await insertCredential({
      id: unknownGcp,
      backend: "gcp_secret_manager",
      retentionExpiresAt: "unreadable",
    });
    await insertCredential({ id: unknownDb, retentionExpiresAt: "unreadable" });
    safeProxy.seedVersion(secretRefOf(expiredGcp));
    safeProxy.seedVersion(secretRefOf(unknownGcp));

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
      cleaned: 2,
      failed: 0,
    });
    expect(safeProxy.destroyed).toEqual([versionRefOf(expiredGcp)]);
    expect((await credentialState(unknownGcp)).secret_retention_expires_at).toBe("unreadable");
    expect((await credentialState(unknownDb)).encrypted_secret_payload).toBe("v2.ciphertext");
  });

  it("cancels only abandoned creations with a readable UTC age", async () => {
    const id = "pcred_mixed_creations";
    const legacyAgo = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString().slice(0, -1).replace("T", " ");
    await insertCredential({
      id,
      status: "creating",
      backend: "gcp_secret_manager",
      createdAt: legacyAgo(3),
    });
    for (const [otherId, createdAt] of [
      ["pcred_fresh_creation", legacyAgo(1)],
      ["pcred_unknown_creation", "unreadable"],
    ]) {
      await insertCredential({
        id: otherId,
        status: "creating",
        backend: "gcp_secret_manager",
        createdAt,
      });
    }

    await getDb(env).transaction(async (tx) => {
      await tx.queryOne("SELECT set_config('TimeZone', ?, true)", [
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ]);
      const store = new ProviderCredentialSecretCleanupStore(tx);
      for (const candidate of await store.listDueContainers(new Date(), 25)) {
        await store.cancelStaleCreations(candidate);
      }
    });
    expect((await credentialState(id)).status).toBe("deactivated");
    expect((await credentialState("pcred_fresh_creation")).status).toBe("creating");
    expect((await credentialState("pcred_unknown_creation")).status).toBe("creating");
  });

  it("retries destruction after failed initial validation despite its failed connection", async () => {
    const id = "pcred_rejected_initial";
    await insertCredential({ id, status: "failed_validation", backend: "gcp_secret_manager" });
    safeProxy.seedVersion(secretRefOf(id));
    await insertConnection("ccn_rejected_initial", id);
    await getDb(env).execute(
      "UPDATE custody_connections SET status = 'failed', last_check_status = 'failed', last_check_at = sdp_iso_now(), last_check_failure_code = 'invalid_credentials' WHERE id = ?",
      ["ccn_rejected_initial"]
    );

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
      cleaned: 1,
    });
    expect(safeProxy.destroyed).toEqual([versionRefOf(id)]);
  });

  it("defers a slow in-flight deletion and the rest of the batch without losing work", async () => {
    const logWarning = vi.spyOn(rootLogger, "warn").mockImplementation(() => rootLogger);
    for (const id of ["pcred_budget_first", "pcred_budget_second"]) {
      await insertCredential({
        id,
        backend: "gcp_secret_manager",
        retentionExpiresAt: "2020-01-01T00:00:00.000Z",
      });
      safeProxy.seedVersion(secretRefOf(id));
    }
    safeProxy.spies.destroy.mockImplementationOnce(
      (_env, _versionRef, signal) =>
        new Promise<void>((_resolve, reject) => {
          required(signal).addEventListener("abort", () => reject(required(signal).reason), {
            once: true,
          });
        })
    );
    await expect(
      cleanupRetiredProviderCredentialSecrets(env, {
        deadlineMs: performance.now() + 500,
      })
    ).resolves.toMatchObject({ cleaned: 0, failed: 0, deferred: 2, deadlineReached: true });
    expect(safeProxy.spies.destroy).toHaveBeenCalledOnce();
    expect(logWarning).toHaveBeenCalledWith(
      {
        organizationId: ORGANIZATION_ID,
        containerOwnerCredentialId: "pcred_budget_first",
        provider: "privy",
        storageBackend: "gcp_secret_manager",
        reason: "cleanup_deadline_reached",
        outcome: "scan_incomplete",
      },
      "provider_credential_cleanup_interrupted"
    );
    expect(logWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORGANIZATION_ID,
        secretVersionRef: versionRefOf("pcred_budget_first"),
        outcome: "destruction_unconfirmed",
      }),
      "provider_credential_secret_destruction_unconfirmed"
    );
    expect(
      (await credentialState("pcred_budget_first")).secret_retention_expires_at
    ).not.toBeNull();
    expect(
      (await credentialState("pcred_budget_second")).secret_retention_expires_at
    ).not.toBeNull();

    await makeCleanupDue("pcred_budget_first");
    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
      cleaned: 2,
    });
    expect([...safeProxy.destroyed].sort()).toEqual([
      versionRefOf("pcred_budget_first"),
      versionRefOf("pcred_budget_second"),
    ]);
  });

  it("atomically clears an expired encrypted-db secret and its retention marker", async () => {
    await insertCredential({
      id: "pcred_expired_encrypted",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
    await expect(credentialState("pcred_expired_encrypted")).resolves.toEqual({
      status: "retired",
      encrypted_secret_payload: null,
      secret_retention_expires_at: null,
    });
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
  });

  it("retains a future rollback target only while its direct child is active", async () => {
    await insertCredential({
      id: "pcred_future_predecessor",
      retentionExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    await insertCredential({
      id: "pcred_active_child",
      status: "active",
      rotatedFromId: "pcred_future_predecessor",
    });

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 0,
      skipped: 0,
      failed: 0,
    });
    expect((await credentialState("pcred_future_predecessor")).encrypted_secret_payload).toBe(
      "v2.ciphertext"
    );

    await getDb(env)
      .prepare(
        `UPDATE provider_credentials
         SET status = 'deactivated', deactivated_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind("pcred_active_child")
      .run();

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
    expect((await credentialState("pcred_future_predecessor")).encrypted_secret_payload).toBeNull();
  });

  it("cleans an expired predecessor even while its direct child is active", async () => {
    await insertCredential({
      id: "pcred_expired_predecessor",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await insertCredential({
      id: "pcred_current_child",
      status: "active",
      rotatedFromId: "pcred_expired_predecessor",
    });

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
  });

  it("does not clean a credential referenced by a non-deactivated connection", async () => {
    await insertCredential({
      id: "pcred_still_referenced",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await insertConnection("conn_credential_cleanup", "pcred_still_referenced");

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 0,
      skipped: 0,
      failed: 0,
    });
    expect((await credentialState("pcred_still_referenced")).encrypted_secret_payload).toBe(
      "v2.ciphertext"
    );
  });

  it("destroys the exact GCP version before clearing the retention marker", async () => {
    await insertCredential({
      id: "pcred_expired_gcp",
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    safeProxy.seedVersion(secretRefOf("pcred_expired_gcp"));

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
    expect(safeProxy.destroyed).toEqual([versionRefOf("pcred_expired_gcp")]);
    expect((await credentialState("pcred_expired_gcp")).secret_retention_expires_at).toBeNull();
  });

  it("lets an in-flight rollback win before destroying the predecessor secret", async () => {
    const predecessorId = "pcred_rollback_wins";
    const currentId = "pcred_rollback_wins_current";
    const connectionId = "conn_rollback_wins";
    const retentionExpiresAt = new Date(Date.now() + 1_500).toISOString();
    await insertCredential({
      id: predecessorId,
      backend: "gcp_secret_manager",
      retentionExpiresAt,
    });
    await insertCredential({ id: currentId, status: "active", rotatedFromId: predecessorId });
    await insertConnection(connectionId, currentId);

    let releaseRollback: (() => void) | undefined;
    let markRollbackReady: (() => void) | undefined;
    const rollbackGate = new Promise<void>((resolve) => {
      releaseRollback = resolve;
    });
    const rollbackReady = new Promise<void>((resolve) => {
      markRollbackReady = resolve;
    });
    const rollback = getDb(env).transaction(async (tx) => {
      const changed = await new ProviderCredentialStore(tx).rollBackCredential({
        organizationId: ORGANIZATION_ID,
        currentId,
        predecessorId,
        predecessorScopeKey: PROJECT_ID,
        expectedConnectionIds: [connectionId],
      });
      expect(changed).toBe(true);
      markRollbackReady?.();
      await rollbackGate;
    });
    await rollbackReady;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, Date.parse(retentionExpiresAt) - Date.now() + 50));
    });

    const cleanupStore = new ProviderCredentialSecretCleanupStore(getDb(env));
    await expect(
      cleanupStore.listPendingDestructions(
        {
          id: predecessorId,
          provider: "privy",
          organization_id: ORGANIZATION_ID,
          secret_ref: secretRefOf(predecessorId),
        },
        25
      )
    ).resolves.toEqual([expect.objectContaining({ id: predecessorId })]);
    const fenced = cleanupStore.fenceGcpCleanupCandidate({
      id: predecessorId,
      expectedSecretVersionRef: versionRefOf(predecessorId),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();

    releaseRollback?.();
    await rollback;
    await expect(fenced).resolves.toBeNull();
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
    await expect(credentialState(predecessorId)).resolves.toMatchObject({
      status: "active",
      secret_retention_expires_at: null,
    });
  });

  it("makes rollback ineligible after cleanup wins", async () => {
    const predecessorId = "pcred_cleanup_wins";
    const currentId = "pcred_cleanup_wins_current";
    const connectionId = "conn_cleanup_wins";
    await insertCredential({
      id: predecessorId,
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await insertCredential({ id: currentId, status: "active", rotatedFromId: predecessorId });
    await insertConnection(connectionId, currentId);
    safeProxy.seedVersion(secretRefOf(predecessorId));

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
    await expect(
      getDb(env).transaction(async (tx) => {
        const changed = await new ProviderCredentialStore(tx).rollBackCredential({
          organizationId: ORGANIZATION_ID,
          currentId,
          predecessorId,
          predecessorScopeKey: PROJECT_ID,
          expectedConnectionIds: [connectionId],
        });
        if (!changed) throw new Error("Rollback is no longer eligible");
      })
    ).rejects.toThrow("Rollback is no longer eligible");
    expect(safeProxy.destroyed).toEqual([versionRefOf(predecessorId)]);
    expect(
      await getDb(env).queryOne<{ provider_credential_id: string }>(
        "SELECT provider_credential_id FROM custody_connections WHERE id = ?",
        [connectionId]
      )
    ).toEqual({ provider_credential_id: currentId });
  });

  it("isolates GCP failures, keeps their marker, and rejects once with redacted telemetry", async () => {
    const rawFailure = `raw upstream detail for ${versionRefOf("pcred_a_failure")}`;
    safeProxy.spies.destroy.mockRejectedValueOnce(new Error(rawFailure));
    const logError = vi.spyOn(rootLogger, "error").mockImplementation(() => rootLogger);
    await insertCredential({
      id: "pcred_a_failure",
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await insertCredential({
      id: "pcred_b_success",
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    safeProxy.seedVersion(secretRefOf("pcred_b_success"));

    await expect(cleanupRetiredProviderCredentialSecrets(env)).rejects.toThrow(
      "Provider Credential secret cleanup failed for 1 row(s)"
    );

    expect(safeProxy.spies.destroy).toHaveBeenCalledTimes(2);
    expect(safeProxy.destroyed).toEqual([versionRefOf("pcred_b_success")]);
    expect((await credentialState("pcred_a_failure")).secret_retention_expires_at).not.toBeNull();
    expect((await credentialState("pcred_b_success")).secret_retention_expires_at).toBeNull();
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        containerOwnerCredentialId: "pcred_a_failure",
        provider: "privy",
        storageBackend: "gcp_secret_manager",
        secretVersionRef: versionRefOf("pcred_a_failure"),
        reason: "secret_cleanup_failed",
      }),
      "provider_credential_orphan_risk"
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain(rawFailure);
    expect(JSON.stringify(logError.mock.calls)).not.toContain("raw upstream detail");
  });

  it("retries exact-version cleanup for a deactivated GCP root on its next container scan", async () => {
    const id = "pcred_deactivated_root";
    const retentionExpiresAt = "2020-01-01T00:00:00.000Z";
    await insertCredential({
      id,
      status: "deactivated",
      backend: "gcp_secret_manager",
      retentionExpiresAt,
    });
    safeProxy.seedVersion(secretRefOf(id));
    safeProxy.spies.destroy.mockRejectedValueOnce(new Error("transient Safe Proxy failure"));

    await expect(cleanupRetiredProviderCredentialSecrets(env)).rejects.toThrow(
      "Provider Credential secret cleanup failed for 1 row(s)"
    );
    await expect(credentialState(id)).resolves.toMatchObject({
      status: "deactivated",
      secret_retention_expires_at: retentionExpiresAt,
    });

    await makeCleanupDue(id);
    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 1,
      skipped: 0,
      failed: 0,
    });
    expect(safeProxy.spies.destroy).toHaveBeenCalledTimes(2);
    expect(safeProxy.destroyed).toEqual([versionRefOf(id)]);
    await expect(credentialState(id)).resolves.toMatchObject({
      status: "deactivated",
      secret_retention_expires_at: null,
    });
  });

  it.each(["failed_validation", "deactivated"] as const)(
    "retries cleanup for a GCP rotation candidate that ends %s without changing its status",
    async (status) => {
      const predecessorId = `pcred_${status}_predecessor`;
      const candidateId = `pcred_${status}_candidate`;
      await insertCredential({ id: predecessorId, status: "active" });
      await insertCredential({
        id: candidateId,
        status: "pending",
        backend: "gcp_secret_manager",
        rotatedFromId: predecessorId,
      });
      const credentialStore = new ProviderCredentialStore(getDb(env));
      const transitioned =
        status === "failed_validation"
          ? await credentialStore.recordRotationFailure(candidateId, "invalid_credentials")
          : await credentialStore.deactivateCredential({
              organizationId: ORGANIZATION_ID,
              credentialId: candidateId,
              expectedStatus: "pending",
              predecessorId,
            });
      expect(transitioned).toBe(true);
      const retentionExpiresAt = (await credentialState(candidateId)).secret_retention_expires_at;
      expect(retentionExpiresAt).toEqual(expect.any(String));
      safeProxy.seedVersion(secretRefOf(candidateId));
      safeProxy.spies.destroy.mockRejectedValueOnce(new Error("transient Safe Proxy failure"));

      await expect(cleanupRetiredProviderCredentialSecrets(env)).rejects.toThrow(
        "Provider Credential secret cleanup failed for 1 row(s)"
      );
      await expect(credentialState(candidateId)).resolves.toMatchObject({
        status,
        secret_retention_expires_at: retentionExpiresAt,
      });

      await makeCleanupDue(candidateId);
      await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
        cleaned: 1,
        skipped: 0,
        failed: 0,
      });
      expect(safeProxy.spies.destroy).toHaveBeenCalledTimes(2);
      expect(safeProxy.destroyed).toEqual([versionRefOf(candidateId)]);
      await expect(credentialState(candidateId)).resolves.toMatchObject({
        status,
        secret_retention_expires_at: null,
      });
    }
  );

  it("preserves a deactivated GCP root marker while a live Connection references it", async () => {
    const id = "pcred_referenced_deactivated_root";
    const retentionExpiresAt = "2020-01-01T00:00:00.000Z";
    await insertCredential({
      id,
      status: "deactivated",
      backend: "gcp_secret_manager",
      retentionExpiresAt,
    });
    await insertConnection("conn_referenced_deactivated_root", id);

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 0,
      skipped: 0,
      failed: 0,
    });
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
    await expect(credentialState(id)).resolves.toMatchObject({
      status: "deactivated",
      secret_retention_expires_at: retentionExpiresAt,
    });
  });

  it("preserves a deactivated GCP root marker if its exact reference changes during destruction", async () => {
    const id = "pcred_deactivated_ref_cas";
    const retentionExpiresAt = "2020-01-01T00:00:00.000Z";
    await insertCredential({
      id,
      status: "deactivated",
      backend: "gcp_secret_manager",
      retentionExpiresAt,
    });
    safeProxy.spies.destroy.mockImplementationOnce(async () => {
      await getDb(env).execute(
        "UPDATE provider_credentials SET secret_version_ref = ? WHERE id = ?",
        [`${secretRefOf(id)}/versions/8`, id]
      );
    });

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 0,
      skipped: 1,
      failed: 0,
    });
    await expect(credentialState(id)).resolves.toMatchObject({
      status: "deactivated",
      secret_retention_expires_at: retentionExpiresAt,
    });
  });

  it("does not clear a GCP marker that changed while the destroy was in flight", async () => {
    await insertCredential({
      id: "pcred_gcp_cas",
      backend: "gcp_secret_manager",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    safeProxy.spies.destroy.mockImplementationOnce(async () => {
      await getDb(env)
        .prepare(`UPDATE provider_credentials SET secret_retention_expires_at = ? WHERE id = ?`)
        .bind("2020-01-02T00:00:00.000Z", "pcred_gcp_cas")
        .run();
    });

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 0,
      skipped: 1,
      failed: 0,
    });
    expect((await credentialState("pcred_gcp_cas")).secret_retention_expires_at).toBe(
      "2020-01-02T00:00:00.000Z"
    );
  });

  it("processes at most 25 rows per tick", async () => {
    for (let index = 0; index < 26; index += 1) {
      await insertCredential({
        id: `pcred_batch_${index.toString().padStart(2, "0")}`,
        retentionExpiresAt: "2020-01-01T00:00:00.000Z",
      });
    }

    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toEqual({
      cleaned: 25,
      skipped: 0,
      failed: 0,
    });
    const remaining = await getDb(env).queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM provider_credentials
       WHERE secret_retention_expires_at IS NOT NULL`
    );
    expect(required(remaining).count).toBe(1);
  });

  it("does not let 25 persistently failing rows starve later cleanup", async () => {
    safeProxy.spies.destroy.mockRejectedValue(new Error("persistent Safe Proxy failure"));
    for (let index = 0; index < 25; index += 1) {
      const id = `pcred_failure_${index.toString().padStart(2, "0")}`;
      await insertCredential({
        id,
        backend: "gcp_secret_manager",
        retentionExpiresAt: "2020-01-01T00:00:00.000Z",
      });
      await getDb(env)
        .prepare(
          "UPDATE provider_credentials SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?"
        )
        .bind(id)
        .run();
    }
    await insertCredential({
      id: "pcred_later_encrypted",
      retentionExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    await getDb(env)
      .prepare(
        "UPDATE provider_credentials SET updated_at = '2020-01-02T00:00:00.000Z' WHERE id = ?"
      )
      .bind("pcred_later_encrypted")
      .run();

    await expect(cleanupRetiredProviderCredentialSecrets(env)).rejects.toThrow(
      "failed for 25 row(s)"
    );
    expect((await credentialState("pcred_later_encrypted")).secret_retention_expires_at).toBeNull();
    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
      cleaned: 0,
      failed: 0,
    });

    expect((await credentialState("pcred_later_encrypted")).secret_retention_expires_at).toBeNull();
  });
});
