// Real PostgreSQL and the external GCP secret-store seam.
import type { CredentialSecretCleanupStatus } from "@sdp/types/custody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { rootLogger } from "@/runtime/logger";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { ProviderCredentialStore } from "@/services/stores/provider-credential.store";
import { ProviderCredentialSecretCleanupStore } from "@/services/stores/provider-credential-secret-cleanup.store";
import { env as baseEnv } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { scanGcpCredentialContainers } from "./provider-credential-container-cleanup";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test" };
const ORG = "org_shared_cleanup_prototype";
const PROJECT = "prj_shared_cleanup_prototype";
const USER = "usr_shared_cleanup_prototype";
const PARENT = "projects/sdp-test/secrets/sdp-provider-credentials-prototype";
const ref = (version: number) => `${PARENT}/versions/${version}`;

function seedVersions(
  safeProxy: ReturnType<typeof stubSafeProxyCredentials>,
  count: number
): string[] {
  return Array.from({ length: count }, () => safeProxy.seedVersion(PARENT));
}

async function reserve(
  id: string,
  version: number,
  predecessor: string | null = null,
  provider: "privy" | "fireblocks" = "privy"
) {
  const row = await new ProviderCredentialStore(getDb(env)).insertCredential({
    id,
    organizationId: ORG,
    projectId: PROJECT,
    provider,
    label: "Prototype",
    scope: "project",
    source: "stored",
    status: "creating",
    stored: { secretRef: PARENT },
    credentialFingerprint: `sha256:${id}`,
    displayMetadata: {},
    version,
    rotatedFromId: predecessor,
    idempotencyKey: id,
    idempotencyFingerprint: id,
    createdBy: USER,
    ownsGcpContainer: version === 1,
  });
  if (version === 1) {
    await getDb(env).execute(
      "UPDATE provider_credentials SET secret_next_scan_at = '2020-01-01' WHERE id = ?",
      [id]
    );
  }
  return row;
}

// Owners created by the previous release have no inventory completion record.
async function requireLegacyInventory() {
  await getDb(env).execute(
    "UPDATE provider_credentials SET secret_initial_cleanup = 'inventory' WHERE secret_ref = ? AND secret_next_scan_at IS NOT NULL",
    [PARENT]
  );
}

async function finalize(id: string, version: number) {
  return new ProviderCredentialStore(getDb(env)).finalizeCredentialCreation({
    organizationId: ORG,
    credentialId: id,
    secretRef: PARENT,
    secretVersionRef: ref(version),
  });
}

function cleanupState(id: string) {
  return getDb(env).queryOne<{
    status: CredentialSecretCleanupStatus;
    retained: boolean;
    timestamped: boolean;
  }>(
    `SELECT secret_cleanup_status AS status, secret_retention_expires_at IS NOT NULL AS retained,
            secret_cleanup_completed_at IS NOT NULL AS timestamped
     FROM provider_credentials WHERE id = ?`,
    [id]
  );
}

describe("shared-container orphan cleanup", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await seedTestDatabase(env);
    await getDb(env).execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Prototype', 'shared-prototype', 'enterprise', 'active')",
      [ORG]
    );
    await getDb(env).execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'shared-prototype@example.test', 1, 'active')",
      [USER]
    );
    await seedDefaultProjects(getDb(env), {
      organizationId: ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
  });

  it("keeps an acknowledged import idle and cleans an exact child without listing versions", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const store = new ProviderCredentialStore(getDb(env));
    await reserve("pcred_idle", 1);
    await finalize("pcred_idle", 1);
    const [kept] = seedVersions(safeProxy, 1);
    expect((await scanGcpCredentialContainers(env)).scanned).toEqual([]);

    await reserve("pcred_child", 2, "pcred_idle");
    const [child] = seedVersions(safeProxy, 1);
    await finalize("pcred_child", 2);
    expect((await scanGcpCredentialContainers(env)).scanned).toEqual([]);
    await store.recordRotationFailure("pcred_child", "invalid_credentials");
    safeProxy.spies.destroy.mockRejectedValueOnce(
      new CredentialSecretStoreError("lost", "UPSTREAM_ERROR")
    );
    const now = Date.now();
    const tick = (minutes: number) =>
      scanGcpCredentialContainers(env, { now: new Date(now + minutes * 60_000) });
    expect((await tick(0)).failed).toEqual([PARENT]);
    expect((await tick(5)).cleaned).toBe(1);
    expect((await tick(10)).scanned).toEqual([]);
    expect(safeProxy.destroyed).toEqual([child]);
    expect(safeProxy.liveVersions(PARENT)).toEqual([kept]);
    expect(safeProxy.spies.list).not.toHaveBeenCalled();
  });

  it("wakes a settled owner when rollback retention expires and leaves the active version alone", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_retained", 1);
    await finalize("pcred_retained", 1);
    await reserve("pcred_active", 2, "pcred_retained");
    await finalize("pcred_active", 2);
    const [retained, active] = seedVersions(safeProxy, 2);
    const db = getDb(env);
    await db.execute(
      "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = 'pcred_retained'"
    );
    await db.execute("UPDATE provider_credentials SET status = 'active' WHERE id = 'pcred_active'");
    expect((await scanGcpCredentialContainers(env)).scanned).toEqual([]);
    await db.execute(
      "UPDATE provider_credentials SET secret_retention_expires_at = sdp_iso_now() WHERE id = 'pcred_retained'"
    );
    expect((await scanGcpCredentialContainers(env)).cleaned).toBe(1);
    expect(safeProxy.destroyed).toEqual([retained]);
    expect(safeProxy.liveVersions(PARENT)).toEqual([active]);
    expect(safeProxy.spies.list).not.toHaveBeenCalled();
  });

  it("arms an idle owner for an uncertain child until a late acknowledgement resolves it", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_known", 1);
    await finalize("pcred_known", 1);
    const [kept] = seedVersions(safeProxy, 1);
    await reserve("pcred_unknown", 2, "pcred_known");
    await new ProviderCredentialStore(getDb(env)).abandonCredentialCreation({
      organizationId: ORG,
      credentialId: "pcred_unknown",
    });
    const now = Date.now();
    const tick = (minutes: number) =>
      scanGcpCredentialContainers(env, { now: new Date(now + minutes * 60_000) });
    expect((await tick(0)).scanned).toEqual([PARENT]);
    seedVersions(safeProxy, 1);
    expect((await tick(5)).cleaned).toBe(1);
    await new ProviderCredentialSecretCleanupStore(getDb(env)).recordAcknowledgedGcpVersion({
      id: "pcred_unknown",
      secretRef: PARENT,
      secretVersionRef: ref(2),
    });
    expect((await tick(10)).cleaned).toBe(1);
    expect((await tick(15)).scanned).toEqual([]);
    expect(safeProxy.spies.list).toHaveBeenCalledTimes(2);
    expect(safeProxy.liveVersions(PARENT)).toEqual([kept]);
  });

  it.each(["privy", "fireblocks"] as const)(
    "cleans %s orphans while preserving active and retained rollback versions",
    async (provider) => {
      const log = vi.spyOn(rootLogger, "info").mockImplementation(() => rootLogger);
      const safeProxy = stubSafeProxyCredentials();
      await reserve("pcred_proto_previous", 1, null, provider);
      await finalize("pcred_proto_previous", 1);
      await requireLegacyInventory();
      await getDb(env).execute(
        "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
        ["pcred_proto_previous"]
      );
      await reserve("pcred_proto_current", 2, "pcred_proto_previous", provider);
      await finalize("pcred_proto_current", 2);
      await getDb(env).execute("UPDATE provider_credentials SET status = 'active' WHERE id = ?", [
        "pcred_proto_current",
      ]);
      seedVersions(safeProxy, 3);

      await scanGcpCredentialContainers(env);

      expect(safeProxy.liveVersions(PARENT)).toEqual([ref(1), ref(2)]);
      expect(safeProxy.destroyed).toEqual([ref(3)]);
      expect(log).toHaveBeenCalledWith(
        {
          organizationId: ORG,
          containerOwnerCredentialId: "pcred_proto_previous",
          providerCredentialId: undefined,
          secretRef: PARENT,
          secretVersionRef: ref(3),
          outcome: "confirmed_destroyed",
          kind: "unreferenced_version",
        },
        "provider_credential_secret_destroyed"
      );
    }
  );

  it("does not destroy a version two Credentials reference", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_shared_retired", 1);
    await finalize("pcred_shared_retired", 1);
    await getDb(env).execute(
      "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ["pcred_shared_retired"]
    );
    await reserve("pcred_shared_duplicate", 2, "pcred_shared_retired");
    await finalize("pcred_shared_duplicate", 1);
    await getDb(env).execute("UPDATE provider_credentials SET status = 'active' WHERE id = ?", [
      "pcred_shared_duplicate",
    ]);
    seedVersions(safeProxy, 1);

    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({
      cleaned: 0,
      skipped: 1,
      failed: [],
    });

    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
    expect(safeProxy.liveVersions(PARENT)).toEqual([ref(1)]);
  });

  it("preserves a written version while its acknowledged writer has not finalized", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_inflight", 1);
    seedVersions(safeProxy, 1);

    const result = await scanGcpCredentialContainers(env);

    expect(safeProxy.liveVersions(PARENT)).toEqual([ref(1)]);
    expect(result.skipped).toBe(1);
    expect(await finalize("pcred_proto_inflight", 1)).toMatchObject({ status: "pending" });
  });

  it("imports a legacy confirmation once without inventing a completion time or retrying the destroy", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const id = "pcred_legacy_destroyed";
    await reserve(id, 1);
    await finalize(id, 1);
    await requireLegacyInventory();
    await getDb(env).execute(
      `UPDATE provider_credentials SET status = 'retired', secret_cleanup_outcome = 'confirmed_destroyed'
       WHERE id = ?`,
      [id]
    );
    const now = Date.now();
    expect((await scanGcpCredentialContainers(env, { now: new Date(now) })).scanned).toEqual([
      PARENT,
    ]);
    expect(await cleanupState(id)).toEqual({
      status: "completed",
      retained: false,
      timestamped: false,
    });
    expect(
      (await scanGcpCredentialContainers(env, { now: new Date(now + 300_000) })).scanned
    ).toEqual([]);
    expect(safeProxy.spies.list).toHaveBeenCalledOnce();
    expect(safeProxy.spies.destroy).not.toHaveBeenCalled();
  });

  it("keeps a retained version's cleanup work until Safe Proxy confirms its destruction", async () => {
    const log = vi.spyOn(rootLogger, "info").mockImplementation(() => rootLogger);
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_delayed_destroy", 1);
    await finalize("pcred_delayed_destroy", 1);
    await getDb(env).execute(
      "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ["pcred_delayed_destroy"]
    );
    seedVersions(safeProxy, 1);
    safeProxy.spies.destroy.mockRejectedValueOnce(
      new CredentialSecretStoreError(
        "Safe Proxy did not confirm the version destroyed",
        "UPSTREAM_ERROR"
      )
    );
    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({
      cleaned: 0,
      failed: [PARENT],
    });
    expect(await cleanupState("pcred_delayed_destroy")).toEqual({
      status: "unconfirmed",
      retained: true,
      timestamped: false,
    });
    expect(log).not.toHaveBeenCalledWith(expect.anything(), "provider_credential_secret_destroyed");

    await expect(
      scanGcpCredentialContainers(env, { now: new Date(Date.now() + 6 * 60_000) })
    ).resolves.toMatchObject({ cleaned: 1, failed: [] });
    expect(await cleanupState("pcred_delayed_destroy")).toEqual({
      status: "completed",
      retained: false,
      timestamped: true,
    });
    expect(safeProxy.liveVersions(PARENT)).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ secretVersionRef: ref(1), outcome: "confirmed_destroyed" }),
      "provider_credential_secret_destroyed"
    );
  });

  it("counts a retained version Safe Proxy no longer holds as cleaned and clears its retention marker", async () => {
    const log = vi.spyOn(rootLogger, "info").mockImplementation(() => rootLogger);
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_already_absent", 1);
    await finalize("pcred_already_absent", 1);
    await getDb(env).execute(
      "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ["pcred_already_absent"]
    );
    safeProxy.spies.destroy.mockRejectedValueOnce(
      new CredentialSecretStoreError("Safe Proxy holds no such version", "MISSING_SECRET")
    );

    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({
      cleaned: 1,
      failed: [],
    });
    expect(safeProxy.spies.destroy.mock.calls.map(([, versionRef]) => versionRef)).toEqual([
      ref(1),
    ]);
    expect(await cleanupState("pcred_already_absent")).toEqual({
      status: "completed",
      retained: false,
      timestamped: true,
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        providerCredentialId: "pcred_already_absent",
        secretVersionRef: ref(1),
        outcome: "already_absent",
        kind: "retained_version",
      }),
      "provider_credential_secret_destroyed"
    );
  });

  it("cancels stale creation before destruction and rejects its late finalization", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_stale", 1);
    await getDb(env).execute(
      "UPDATE provider_credentials SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ["pcred_proto_stale"]
    );
    seedVersions(safeProxy, 1);
    const destroy = required(safeProxy.spies.destroy.getMockImplementation());
    safeProxy.spies.destroy.mockImplementationOnce(async (...args) => {
      expect(await finalize("pcred_proto_stale", 1)).toBeNull();
      return destroy(...args);
    });

    await scanGcpCredentialContainers(env);

    expect(safeProxy.destroyed).toEqual([ref(1)]);
    expect(await finalize("pcred_proto_stale", 1)).toBeNull();
  });

  it("uses DB references committed during inventory instead of a stale pre-inventory view", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_existing", 1);
    await finalize("pcred_proto_existing", 1);
    await requireLegacyInventory();
    seedVersions(safeProxy, 1);
    const list = required(safeProxy.spies.list.getMockImplementation());
    safeProxy.spies.list.mockImplementationOnce(async (...args) => {
      await reserve("pcred_proto_during_list", 2, "pcred_proto_existing");
      seedVersions(safeProxy, 1);
      await finalize("pcred_proto_during_list", 2);
      return list(...args);
    });

    await scanGcpCredentialContainers(env);

    expect(safeProxy.liveVersions(PARENT)).toEqual([ref(1), ref(2)]);
  });

  it("destroys a version whose write answer was lost after the attempt was cancelled", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_lost_reply", 1);
    seedVersions(safeProxy, 1);
    await new ProviderCredentialStore(getDb(env)).abandonCredentialCreation({
      organizationId: ORG,
      credentialId: "pcred_proto_lost_reply",
    });

    await scanGcpCredentialContainers(env);

    expect(safeProxy.destroyed).toEqual([ref(1)]);
  });

  it("leaves a listed version already scheduled for destruction alone", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_scheduled", 1);
    await new ProviderCredentialStore(getDb(env)).abandonCredentialCreation({
      organizationId: ORG,
      credentialId: "pcred_proto_scheduled",
    });
    seedVersions(safeProxy, 2);
    safeProxy.spies.list.mockResolvedValueOnce([
      { ref: ref(1), state: "destroy_scheduled" },
      { ref: ref(2), state: "enabled" },
    ]);

    await scanGcpCredentialContainers(env);

    expect(safeProxy.destroyed).toEqual([ref(2)]);
  });

  it("finds a late version even after the attempt's absence marker was closed", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_late", 1);
    await new ProviderCredentialStore(getDb(env)).abandonCredentialCreation({
      organizationId: ORG,
      credentialId: "pcred_proto_late",
    });
    await getDb(env).execute(
      `UPDATE provider_credentials SET secret_retention_expires_at = NULL,
         secret_cleanup_outcome = 'assumed_absent', secret_cleanup_absent_since = '2020-01-01T00:00:00.000Z'
       WHERE id = ?`,
      ["pcred_proto_late"]
    );
    await scanGcpCredentialContainers(env);
    seedVersions(safeProxy, 1);

    await scanGcpCredentialContainers(env, { now: new Date(Date.now() + 6 * 60_000) });

    expect(safeProxy.destroyed).toEqual([ref(1)]);
  });

  it("does not destroy a rotation started after the inventory was captured", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_before_sweep", 1);
    await finalize("pcred_proto_before_sweep", 1);
    await requireLegacyInventory();
    seedVersions(safeProxy, 2);
    const destroy = required(safeProxy.spies.destroy.getMockImplementation());
    safeProxy.spies.destroy.mockImplementationOnce(async (...args) => {
      await reserve("pcred_proto_during_sweep", 3, "pcred_proto_before_sweep");
      seedVersions(safeProxy, 1);
      await finalize("pcred_proto_during_sweep", 3);
      return destroy(...args);
    });

    await scanGcpCredentialContainers(env);

    expect(safeProxy.liveVersions(PARENT)).toEqual([ref(1), ref(3)]);
  });

  it("converges after a lost destroy reply", async () => {
    const errorLog = vi.spyOn(rootLogger, "error").mockImplementation(() => rootLogger);
    const successLog = vi.spyOn(rootLogger, "info").mockImplementation(() => rootLogger);
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_destroy_reply", 1);
    await new ProviderCredentialStore(getDb(env)).abandonCredentialCreation({
      organizationId: ORG,
      credentialId: "pcred_proto_destroy_reply",
    });
    seedVersions(safeProxy, 1);
    const destroy = required(safeProxy.spies.destroy.getMockImplementation());
    safeProxy.spies.destroy.mockImplementationOnce(async (...args) => {
      await destroy(...args);
      throw new CredentialSecretStoreError("Destroy answer lost", "UPSTREAM_ERROR");
    });

    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({ failed: [PARENT] });
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        secretRef: PARENT,
        secretVersionRef: ref(1),
        reason: "secret_cleanup_failed",
      }),
      "provider_credential_orphan_risk"
    );
    expect(successLog).not.toHaveBeenCalledWith(
      expect.anything(),
      "provider_credential_secret_destroyed"
    );
    await expect(
      scanGcpCredentialContainers(env, { now: new Date(Date.now() + 6 * 60_000) })
    ).resolves.toMatchObject({ cleaned: 0, failed: [] });

    expect(safeProxy.liveVersions(PARENT)).toEqual([]);
  });

  it("cancels stale creation even when the inventory is unavailable", async () => {
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_proto_inventory_down", 1);
    await getDb(env).execute(
      "UPDATE provider_credentials SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ["pcred_proto_inventory_down"]
    );
    safeProxy.spies.list.mockRejectedValueOnce(
      new CredentialSecretStoreError("Safe Proxy unavailable", "UPSTREAM_ERROR")
    );

    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({ failed: [PARENT] });

    expect(
      await new ProviderCredentialStore(getDb(env)).findLifecycleCredential(
        ORG,
        "pcred_proto_inventory_down"
      )
    ).toMatchObject({ status: "deactivated" });
  });

  it("logs the exact orphan version when its destroy reply is lost at the deadline", async () => {
    const warning = vi.spyOn(rootLogger, "warn").mockImplementation(() => rootLogger);
    const info = vi.spyOn(rootLogger, "info").mockImplementation(() => rootLogger);
    const safeProxy = stubSafeProxyCredentials();
    await reserve("pcred_deadline_audit", 1);
    await finalize("pcred_deadline_audit", 1);
    await requireLegacyInventory();
    seedVersions(safeProxy, 2);
    const time = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(time);
    const destroy = required(safeProxy.spies.destroy.getMockImplementation());
    safeProxy.spies.destroy.mockImplementationOnce(async (...args) => {
      await destroy(...args);
      clock.mockReturnValue(time + 101_000);
      throw new CredentialSecretStoreError("Destroy answer lost", "UPSTREAM_ERROR");
    });
    await expect(scanGcpCredentialContainers(env)).resolves.toMatchObject({
      deadlineReached: true,
      cleaned: 0,
      failed: [],
    });
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        secretRef: PARENT,
        secretVersionRef: ref(2),
        outcome: "destruction_unconfirmed",
      }),
      "provider_credential_secret_destruction_unconfirmed"
    );
    expect(info).not.toHaveBeenCalledWith(
      expect.anything(),
      "provider_credential_secret_destroyed"
    );
  });
});
