// Uses the production scan-owner migration in the test database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import {
  CredentialSecretStoreError,
  prepareGcpCredentialSecret,
} from "@/services/credential-secret-store";
import { env as baseEnv } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { scanGcpCredentialContainers } from "./provider-credential-container-cleanup";

const env = { ...baseEnv, GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test" };
const ORG = "org_scan_schedule_prototype";
const PROJECT = "prj_scan_schedule_prototype";
const USER = "usr_scan_schedule_prototype";
const NOW = new Date("2030-01-01T10:00:00.000Z");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const unavailable = () =>
  new CredentialSecretStoreError("Safe Proxy unavailable", "UPSTREAM_ERROR");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function seedContainer(suffix: string, due = NOW): Promise<string> {
  const id = `pcred_scan_schedule_${suffix}`;
  const parent = required(prepareGcpCredentialSecret(env, id).secretRef);
  await getDb(env).execute(
    `INSERT INTO provider_credentials
       (id, organization_id, project_id, provider, label, scope, source, storage_backend,
        secret_ref, secret_version_ref, credential_fingerprint, status, created_by,
        secret_next_scan_at)
     VALUES (?, ?, ?, 'privy', 'Schedule prototype', 'project', 'stored',
             'gcp_secret_manager', ?, ?, ?, 'pending', ?, ?::timestamptz)`,
    [id, ORG, PROJECT, parent, `${parent}/versions/1`, `sha256:${id}`, USER, due.toISOString()]
  );
  return parent;
}

describe("single-column container scan scheduling", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await seedTestDatabase(env);
    await getDb(env).execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Schedule prototype', 'scan-schedule-prototype', 'enterprise', 'active')",
      [ORG]
    );
    await getDb(env).execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'scan-schedule-prototype@example.test', 1, 'active')",
      [USER]
    );
    await seedDefaultProjects(getDb(env), {
      organizationId: ORG,
      createdBy: USER,
      members: [],
      ids: { sandbox: PROJECT, production: `${PROJECT}_production` },
    });
  });

  it("scans a due container, skips it before the next interval, then finds a later orphan", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const parent = await seedContainer("due");
    const [kept, orphan] = [safeProxy.seedVersion(parent), safeProxy.seedVersion(parent)];

    await scanGcpCredentialContainers(env, { now: NOW });
    expect(safeProxy.destroyed).toEqual([orphan]);
    const late = safeProxy.seedVersion(parent);
    await scanGcpCredentialContainers(env, { now: later(1) });
    expect(safeProxy.liveVersions(parent)).toEqual([kept, late]);
    await scanGcpCredentialContainers(env, { now: later(5) });
    expect(safeProxy.liveVersions(parent)).toEqual([kept]);
  });

  it("continues past a failed container and does not starve later containers in a bounded batch", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const first = await seedContainer("a", later(-2));
    const second = await seedContainer("b", later(-1));
    const third = await seedContainer("c");
    for (const parent of [first, second, third]) {
      safeProxy.seedVersion(parent);
      safeProxy.seedVersion(parent);
    }
    safeProxy.spies.list.mockRejectedValueOnce(unavailable());

    const result = await scanGcpCredentialContainers(env, { now: NOW, limit: 2 });

    expect(result).toMatchObject({ scanned: [second], failed: [first] });
    expect(safeProxy.liveVersions(third)).toEqual([`${third}/versions/1`, `${third}/versions/2`]);
    expect(await scanGcpCredentialContainers(env, { now: NOW, limit: 2 })).toMatchObject({
      scanned: [third],
      failed: [],
    });
    expect(safeProxy.liveVersions(third)).toEqual([`${third}/versions/1`]);
  });

  it("retries without the first worker finishing and ignores that worker's late completion", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const parent = await seedContainer("interrupted");
    const kept = safeProxy.seedVersion(parent);
    safeProxy.seedVersion(parent);
    const started = deferred();
    const release = deferred();
    safeProxy.spies.list.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw unavailable();
    });
    const first = scanGcpCredentialContainers(env, { now: NOW });
    try {
      await started.promise;
      expect(await scanGcpCredentialContainers(env, { now: later(1) })).toMatchObject({
        scanned: [],
        failed: [],
      });
      expect(await scanGcpCredentialContainers(env, { now: later(5) })).toMatchObject({
        scanned: [parent],
        failed: [],
      });
    } finally {
      release.resolve();
      await first;
    }
    expect((await first).failed).toEqual([parent]);
    expect(safeProxy.liveVersions(parent)).toEqual([kept]);
    const late = safeProxy.seedVersion(parent);
    await scanGcpCredentialContainers(env, { now: later(6) });
    expect(safeProxy.liveVersions(parent)).toEqual([kept, late]);
    await scanGcpCredentialContainers(env, { now: later(10) });
    expect(safeProxy.liveVersions(parent)).toEqual([kept]);
  });

  it("admits one of two workers that both selected the same due owner", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const parent = await seedContainer("concurrent");
    safeProxy.seedVersion(parent);
    const orphan = safeProxy.seedVersion(parent);
    const db = getDb(env);
    const queryMany = db.queryMany.bind(db);
    const bothSelected = deferred();
    let selected = 0;
    // Hold two real PostgreSQL SELECT replies at the DB transport seam.
    // Rows and competing UPDATE statements are never fabricated.
    vi.spyOn(db, "queryMany").mockImplementation(
      async <T>(query: string, params?: readonly unknown[]) => {
        const rows = await queryMany<T>(query, params);
        if (query.includes("secret_next_scan_at")) {
          if (++selected === 2) bothSelected.resolve();
          await bothSelected.promise;
        }
        return rows;
      }
    );

    const results = await Promise.all([
      scanGcpCredentialContainers(env, { now: NOW }),
      scanGcpCredentialContainers(env, { now: NOW }),
    ]);

    expect(results.flatMap((result) => result.scanned)).toEqual([parent]);
    expect(safeProxy.destroyed).toEqual([orphan]);
  });

  it("does not advance unstarted containers when the job admission budget ends", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const first = await seedContainer("budget_a", later(-1));
    const second = await seedContainer("budget_b");
    for (const parent of [first, second]) {
      safeProxy.seedVersion(parent);
      safeProxy.seedVersion(parent);
    }
    expect(
      await scanGcpCredentialContainers(env, { now: NOW, deadlineMs: performance.now() - 1 })
    ).toMatchObject({ scanned: [], failed: [], deadlineReached: true });

    const deadline = performance.now() + 100_000;
    const list = required(safeProxy.spies.list.getMockImplementation());
    const clock = vi.spyOn(performance, "now");
    safeProxy.spies.list.mockImplementationOnce(async (...args) => {
      clock.mockReturnValue(deadline + 1);
      return list(...args);
    });
    expect(
      await scanGcpCredentialContainers(env, { now: NOW, deadlineMs: deadline })
    ).toMatchObject({ scanned: [], failed: [], deadlineReached: true });
    clock.mockRestore();
    expect(safeProxy.liveVersions(second)).toEqual([
      `${second}/versions/1`,
      `${second}/versions/2`,
    ]);
    expect(await scanGcpCredentialContainers(env, { now: NOW })).toMatchObject({
      scanned: [second],
      failed: [],
    });
    expect(safeProxy.liveVersions(second)).toEqual([`${second}/versions/1`]);
  });

  it.each([true, false])(
    "recovers after losing the scheduling UPDATE response (committed: %s)",
    async (committed) => {
      const safeProxy = stubSafeProxyCredentials();
      const parent = await seedContainer("update_reply");
      const kept = safeProxy.seedVersion(parent);
      const orphan = safeProxy.seedVersion(parent);
      const db = getDb(env);
      const execute = db.execute.bind(db);
      vi.spyOn(db, "execute").mockImplementationOnce(async (sql, params) => {
        if (committed) await execute(sql, params);
        throw new Error("Scheduling UPDATE response lost");
      });

      await expect(scanGcpCredentialContainers(env, { now: NOW })).resolves.toMatchObject({
        failed: [parent],
      });
      expect(safeProxy.liveVersions(parent)).toEqual([kept, orphan]);
      expect(await scanGcpCredentialContainers(env, { now: NOW })).toMatchObject({
        scanned: committed ? [] : [parent],
        failed: [],
      });
      await scanGcpCredentialContainers(env, { now: later(5) });
      expect(safeProxy.liveVersions(parent)).toEqual([kept]);
    }
  );

  it("keeps scheduling on the retired owner after rotation and organization soft deletion", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const parent = await seedContainer("retired_owner");
    await getDb(env).execute(
      "UPDATE provider_credentials SET status = 'retired', secret_retention_expires_at = '2099-01-01T00:00:00.000Z' WHERE secret_ref = ?",
      [parent]
    );
    await getDb(env).execute(
      `INSERT INTO provider_credentials
         (id, organization_id, project_id, provider, label, scope, source, storage_backend,
          secret_ref, secret_version_ref, credential_fingerprint, status, created_by,
          credential_version, rotated_from_provider_credential_id)
       VALUES ('pcred_scan_schedule_current', ?, ?, 'privy', 'Current', 'project', 'stored',
               'gcp_secret_manager', ?, ?, 'sha256:pcred_scan_schedule_retired_owner', 'active',
               ?, 2, 'pcred_scan_schedule_retired_owner')`,
      [ORG, PROJECT, parent, `${parent}/versions/2`, USER]
    );
    await getDb(env).execute("UPDATE organizations SET status = 'deleted' WHERE id = ?", [ORG]);
    const [retained, active, orphan] = [1, 2, 3].map(() => safeProxy.seedVersion(parent));

    expect(await scanGcpCredentialContainers(env, { now: NOW })).toMatchObject({
      scanned: [parent],
      failed: [],
    });

    expect(safeProxy.liveVersions(parent)).toEqual([retained, active]);
    expect(safeProxy.destroyed).toEqual([orphan]);
  });

  it("does not reach Safe Proxy when the scheduling UPDATE returns after the admission deadline", async () => {
    const safeProxy = stubSafeProxyCredentials();
    const parent = await seedContainer("slow_update");
    const kept = safeProxy.seedVersion(parent);
    const orphan = safeProxy.seedVersion(parent);
    const db = getDb(env);
    const execute = db.execute.bind(db);
    const deadline = performance.now() + 100_000;
    const clock = vi.spyOn(performance, "now");
    vi.spyOn(db, "execute").mockImplementationOnce(async (sql, params) => {
      const changed = await execute(sql, params);
      clock.mockReturnValue(deadline + 1);
      return changed;
    });

    expect(
      await scanGcpCredentialContainers(env, { now: NOW, deadlineMs: deadline })
    ).toMatchObject({ scanned: [], failed: [], deadlineReached: true });
    clock.mockRestore();
    expect(safeProxy.spies.list).not.toHaveBeenCalled();
    expect(safeProxy.liveVersions(parent)).toEqual([kept, orphan]);
    await scanGcpCredentialContainers(env, { now: later(5) });
    expect(safeProxy.liveVersions(parent)).toEqual([kept]);
  });
});
