import { PROVIDER_CREDENTIAL_STATUSES } from "@sdp/types/custody";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { AppError } from "@/lib/errors";
import type { JsonValue } from "@/lib/idempotency";
import { mapErrorStatusCode } from "@/lib/response";
import { databaseIdentityBoundary } from "@/middleware/database-identity";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { getLogger } from "@/runtime/logger";
import {
  createCredentialSecretStore,
  prepareGcpCredentialSecret,
} from "@/services/credential-secret-store";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";
import { cleanupRetiredProviderCredentialSecrets } from "@/services/jobs/cleanup-provider-credential-secrets";
import { scanGcpCredentialContainers } from "@/services/jobs/provider-credential-container-cleanup";
import { ProviderCredentialStore } from "@/services/stores/provider-credential.store";
import { seedByokCustodyWallet } from "@/test/helpers/custody";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import {
  activateTestCustodyConnection,
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  type TestStoredProviderCredential,
} from "@/test/helpers/custody-connections";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { DEFAULT_PROJECT_NAME } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores, seedRateLimit } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { internalCustody } from "./index";

const ORGANIZATION_ID = "org_provider_credential_lifecycle";
const USER_ID = "usr_provider_credential_lifecycle";
const PROJECT_A_ID = "prj_provider_credential_lifecycle_a";
const PROJECT_B_ID = `${PROJECT_A_ID}_production`;
const CREDENTIAL_ID = "pcred_provider_credential_lifecycle";
const CONNECTION_A_ID = "cconn_provider_credential_lifecycle_a";
const APP_ID = "privy-lifecycle-app";
const APP_SECRET = "privy-lifecycle-secret";
const ORIGINAL_SECRET_BACKEND = env.CREDENTIAL_SECRET_STORE_BACKEND;
const ORIGINAL_ENCRYPTION_KEY = env.CUSTODY_ENCRYPTION_KEY;
const ORIGINAL_GCP_PROJECT_ID = env.GCP_SECRET_MANAGER_PROJECT_ID;
const ORIGINAL_GCP_PREFIX = env.GCP_SECRET_MANAGER_SECRET_PREFIX;
const ORIGINAL_GCP_API_BASE_URL = env.GCP_SECRET_MANAGER_API_BASE_URL;
const gcpAddVersionBodySchema = z.object({ payload: z.object({ data: z.string() }) });
const credentialResponseSchema = z.object({
  data: z.looseObject({ providerCredential: z.looseObject({ id: z.string().min(1) }) }),
});

let clerkToken: string;

function buildApp() {
  const app = new Hono<{ Bindings: Env }>();

  app.use("*", databaseIdentityBoundary());
  app.use("*", kvStoreMiddleware());
  app.use("*", async (c, next) => {
    c.set("requestId", "req_provider_credential_lifecycle");
    await next();
  });
  app.route("/internal/dashboard/custody", internalCustody);
  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(
        { error: error.toResponse().error, meta: { requestId: c.get("requestId") } },
        mapErrorStatusCode(error.statusCode)
      );
    }
    throw error;
  });

  return app;
}

async function seedActiveProjectCredential(): Promise<void> {
  const stored = await createCredentialSecretStore(env).write({
    orgId: ORGANIZATION_ID,
    provider: "privy",
    providerCredentialId: CREDENTIAL_ID,
    payload: { appId: APP_ID, appSecret: APP_SECRET },
  });
  const fingerprint = await getPrivyProviderAccountFingerprint(APP_ID);
  const db = getDb(env);
  const credential: TestStoredProviderCredential = {
    id: CREDENTIAL_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_A_ID,
    provider: "privy",
    label: "Project Privy",
    stored,
    credentialFingerprint: fingerprint,
    displayMetadata: { appIdSuffix: APP_ID.slice(-4) },
    status: "active",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: new Date().toISOString(),
    deactivatedAt: null,
    createdBy: USER_ID,
  };
  await insertTestStoredProviderCredential(db, credential);
  const walletId = "cwlt_provider_credential_lifecycle_a";
  await insertTestCustodyConnection(db, {
    id: CONNECTION_A_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_A_ID,
    provider: "privy",
    credential,
    fireblocksVaultAccountId: null,
    status: "pending",
    setupMetadata: {},
    providerAccountFingerprint: fingerprint,
    lastCheckStatus: null,
    lastCheckAt: null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: new Date().toISOString(),
  });
  await seedByokCustodyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_A_ID,
    provider: "privy",
    custodyConnectionId: CONNECTION_A_ID,
    id: walletId,
    walletId: `provider-${walletId}`,
    publicKey: `address-${walletId}`,
  });
  await activateTestCustodyConnection(db, {
    connectionId: CONNECTION_A_ID,
    custodyWalletId: walletId,
    providerAccountFingerprint: fingerprint,
  });
}

async function lifecycleRequest(
  path: string,
  options: { method: "POST"; body?: JsonValue; key?: string }
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${clerkToken}`,
    "X-Project-ID": PROJECT_A_ID,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.key !== undefined) headers["Idempotency-Key"] = options.key;
  return buildApp().request(
    `/internal/dashboard/custody${path}`,
    {
      method: "POST",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    },
    env
  );
}

async function readConnectionCredential(): Promise<Response> {
  return buildApp().request(
    `/internal/dashboard/custody/connections/${CONNECTION_A_ID}/provider-credential/lifecycle`,
    { headers: { Authorization: `Bearer ${clerkToken}`, "X-Project-ID": PROJECT_A_ID } },
    env
  );
}

async function rotationFailureEvents() {
  return getDb(env).queryMany<{
    resource_id: string;
    status: string;
    failure_code: string;
  }>(
    `SELECT resource_id, status, metadata::jsonb ->> 'failureCode' AS failure_code
     FROM audit_logs
     WHERE organization_id = ? AND action = 'rotate'
       AND metadata::jsonb ->> 'event' = 'provider_credential_rotation_rejected'`,
    [ORGANIZATION_ID]
  );
}

async function lifecycleAuditAttempts(action: "submit" | "rotate" | "rollback") {
  return getDb(env).queryMany<{
    intent_id: string;
    credential_id: string;
    user_id: string;
    request_id: string;
    intent_event: string;
    outcome_event: string | null;
    outcome_status: string | null;
    failure_code: string | null;
  }>(
    `SELECT intent.resource_id AS intent_id,
            intent.metadata::jsonb -> 'target' ->> 'resourceId' AS credential_id,
            intent.user_id, intent.request_id,
            intent.metadata::jsonb -> 'target' -> 'metadata' ->> 'event' AS intent_event,
            outcome.metadata::jsonb ->> 'event' AS outcome_event,
            outcome.status AS outcome_status,
            outcome.metadata::jsonb ->> 'failureCode' AS failure_code
     FROM audit_logs intent
     LEFT JOIN audit_logs outcome
       ON outcome.organization_id = intent.organization_id
       AND outcome.metadata::jsonb ->> 'auditIntentId' = intent.resource_id
     WHERE intent.organization_id = ?
       AND intent.metadata::jsonb ->> 'auditPhase' = 'intent'
       AND intent.metadata::jsonb -> 'target' ->> 'action' = ?
     ORDER BY intent.ledger_sequence`,
    [ORGANIZATION_ID, action]
  );
}

function mockGcpRotation(
  options: {
    beforeAddResponse?: () => Promise<void>;
    inventory?: (secretRef: string) => Response | Promise<Response>;
    destroyFailure?: boolean;
    writeFailure?: "create" | "lost_response";
    privyStatuses?: number[];
  } = {}
) {
  env.CREDENTIAL_SECRET_STORE_BACKEND = "gcp_secret_manager";
  env.GCP_SECRET_MANAGER_PROJECT_ID = "sdp-lifecycle-test";
  env.GCP_SECRET_MANAGER_SECRET_PREFIX = "sdp-provider-credentials";
  env.GCP_SECRET_MANAGER_API_BASE_URL = "https://gcp-lifecycle.test";
  const requests: Array<{ url: string; method: string }> = [];
  const versions = new Map<string, string>();
  const destroyedVersions = new Set<string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url: url.href, method: init?.method ?? "GET" });
    if (url.hostname === "metadata.google.internal") {
      return url.pathname.endsWith("/numeric-project-id")
        ? new Response("1234567890")
        : Response.json({ access_token: "gcp-test-token", expires_in: 300 });
    }
    if (url.hostname === "api.privy.io") {
      return Response.json({ data: [] }, { status: options.privyStatuses?.shift() ?? 200 });
    }
    if (url.hostname !== "gcp-lifecycle.test") throw new Error("Unexpected provider request");
    // Accept either project spelling while GCP responses and inventory stay canonical.
    const resourceRef = url.pathname
      .slice(4)
      .replace("projects/sdp-lifecycle-test/", "projects/1234567890/");
    const secretId = url.searchParams.get("secretId");
    if (secretId) {
      if (options.writeFailure === "create") return new Response(null, { status: 503 });
      return Response.json({ name: `projects/1234567890/secrets/${secretId}` });
    }
    if (url.pathname.endsWith(":addVersion")) {
      const parent = resourceRef.slice(0, -":addVersion".length);
      const priorVersions = [...versions.keys()]
        .filter((ref) => ref.startsWith(`${parent}/versions/`))
        .map((ref) => Number(ref.split("/").at(-1)));
      const versionRef = `${parent}/versions/${Math.max(6, ...priorVersions) + 1}`;
      const body = gcpAddVersionBodySchema.parse(JSON.parse(String(required(init).body)));
      versions.set(versionRef, body.payload.data);
      await options.beforeAddResponse?.();
      if (options.writeFailure === "lost_response") throw new Error("Lost GCP response");
      return Response.json({ name: versionRef });
    }
    if (url.pathname.endsWith(":access")) {
      const versionRef = resourceRef.slice(0, -":access".length);
      return Response.json({ payload: { data: versions.get(versionRef) } });
    }
    if (url.pathname.endsWith("/versions")) {
      const secretRef = resourceRef.slice(0, -"/versions".length);
      if (options.inventory) return options.inventory(secretRef);
      return Response.json({
        versions: [...versions.keys()]
          .filter((name) => name.startsWith(`${secretRef}/versions/`))
          .filter((name) => !url.searchParams.has("filter") || !destroyedVersions.has(name))
          .map((name) => ({ name, state: destroyedVersions.has(name) ? "DESTROYED" : "ENABLED" })),
      });
    }
    if (url.pathname.endsWith(":destroy")) {
      if (options.destroyFailure) return new Response(null, { status: 503 });
      const versionRef = resourceRef.slice(0, -":destroy".length);
      destroyedVersions.add(versionRef);
      return Response.json({ name: versionRef, state: "DESTROYED" });
    }
    if (versions.has(resourceRef))
      return Response.json({
        name: resourceRef,
        state: destroyedVersions.has(resourceRef) ? "DESTROYED" : "ENABLED",
      });
    throw new Error("Unexpected GCP request");
  };
  vi.stubGlobal("fetch", fetcher);
  return { requests, versions };
}

function firstPersistedGcpVersionRef(gcp: ReturnType<typeof mockGcpRotation>): string {
  const [versionRef] = gcp.versions.keys();
  if (!versionRef) throw new Error("No GCP version was written");
  return versionRef.replace("projects/1234567890/", "projects/sdp-lifecycle-test/");
}

async function seedActiveGcpCredential(gcp: ReturnType<typeof mockGcpRotation>) {
  const secretRef = required(prepareGcpCredentialSecret(env, CREDENTIAL_ID).secretRef);
  const versionRef = `${secretRef.replace("projects/sdp-lifecycle-test/", "projects/1234567890/")}/versions/1`;
  gcp.versions.set(
    versionRef,
    Buffer.from(JSON.stringify({ appId: APP_ID, appSecret: APP_SECRET })).toString("base64")
  );
  await getDb(env).execute(
    `UPDATE provider_credentials SET storage_backend = 'gcp_secret_manager',
       secret_ref = ?, secret_version_ref = ?, encrypted_secret_payload = NULL,
       secret_next_scan_at = clock_timestamp() WHERE id = ?`,
    [secretRef, versionRef, CREDENTIAL_ID]
  );
  return secretRef;
}

function holdFirstSecretRead(credentialId: string) {
  const findWithSecret = ProviderCredentialStore.prototype.findLifecycleCredentialWithSecret;
  const started = deferred<void>();
  const released = deferred<void>();
  let held = false;
  vi.spyOn(
    ProviderCredentialStore.prototype,
    "findLifecycleCredentialWithSecret"
  ).mockImplementation(async function (this: ProviderCredentialStore, organizationId, id) {
    if (!held && id === credentialId) {
      held = true;
      started.resolve();
      await released.promise;
    }
    return findWithSecret.call(this, organizationId, id);
  });
  return { started: started.promise, release: () => released.resolve() };
}

async function activeConnectionCredentialIds() {
  return getDb(env).queryMany<{ provider_credential_id: string }>(
    "SELECT provider_credential_id FROM custody_connections WHERE status = 'active' ORDER BY id"
  );
}

describe("provider credential lifecycle", () => {
  beforeEach(async () => {
    env.CREDENTIAL_SECRET_STORE_BACKEND = "encrypted_db";
    env.CUSTODY_ENCRYPTION_KEY = Buffer.alloc(32, 19).toString("base64");
    await seedTestDatabase(env);
    clerkToken = await seedCustodyAdmin(env, {
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      projectId: PROJECT_A_ID,
      tier: "enterprise",
    });
    await seedActiveProjectCredential();
  });

  afterEach(async () => {
    env.CREDENTIAL_SECRET_STORE_BACKEND = ORIGINAL_SECRET_BACKEND;
    env.CUSTODY_ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
    env.GCP_SECRET_MANAGER_PROJECT_ID = ORIGINAL_GCP_PROJECT_ID;
    env.GCP_SECRET_MANAGER_SECRET_PREFIX = ORIGINAL_GCP_PREFIX;
    env.GCP_SECRET_MANAGER_API_BASE_URL = ORIGINAL_GCP_API_BASE_URL;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await clearKVStores(env);
  });

  it("rotates a GCP credential into a new exact version of the same container", async () => {
    const gcp = mockGcpRotation();
    const parent = await seedActiveGcpCredential(gcp);
    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "shared-gcp-parent",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-gcp-secret" } },
    });
    expect(response.status).toBe(200);
    const rows = await getDb(env).queryMany<{ secret_ref: string; secret_version_ref: string }>(
      "SELECT secret_ref, secret_version_ref FROM provider_credentials ORDER BY credential_version"
    );
    expect(rows.map((row) => row.secret_ref)).toEqual([parent, parent]);
    expect(new Set(rows.map((row) => row.secret_version_ref)).size).toBe(2);
    expect(gcp.requests.some(({ url }) => url.includes("?secretId="))).toBe(false);
  });

  it("persists the first GCP container's scan schedule before the external write completes", async () => {
    const gcp = mockGcpRotation({
      beforeAddResponse: async () => {
        const row = await getDb(env).queryOne<{ scheduled: boolean }>(
          "SELECT secret_next_scan_at IS NOT NULL AS scheduled FROM provider_credentials WHERE status = 'creating'"
        );
        expect(row).toEqual({ scheduled: true });
      },
    });
    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "first-gcp-owner",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "first-owner-secret" } },
    });
    expect(response.status).toBe(200);
    expect(gcp.versions.size).toBe(1);
  });

  it("keeps scan ownership with each GCP container across backend changes", async () => {
    const gcp = mockGcpRotation();
    let current = CREDENTIAL_ID;
    for (const [index, backend] of (
      ["gcp_secret_manager", "encrypted_db", "gcp_secret_manager"] as const
    ).entries()) {
      env.CREDENTIAL_SECRET_STORE_BACKEND = backend;
      const response = await lifecycleRequest(`/provider-credentials/${current}/rotate`, {
        method: "POST",
        key: `backend-change-${index}`,
        body: {
          provider: "privy",
          fields: { appId: APP_ID, appSecret: `backend-change-secret-${index}` },
        },
      });
      expect(response.status).toBe(200);
      current = credentialResponseSchema.parse(await response.json()).data.providerCredential.id;
    }
    const rows = await getDb(env).queryMany<{
      storage_backend: string;
      owns_scan: boolean;
      secret_ref: string | null;
    }>(
      "SELECT storage_backend, secret_next_scan_at IS NOT NULL AS owns_scan, secret_ref FROM provider_credentials ORDER BY credential_version"
    );
    expect(rows.map((row) => row.storage_backend)).toEqual([
      "encrypted_db",
      "gcp_secret_manager",
      "encrypted_db",
      "gcp_secret_manager",
    ]);
    expect(rows.map((row) => row.owns_scan)).toEqual([false, true, false, true]);
    expect(required(rows[1]).secret_ref).not.toBe(required(rows[3]).secret_ref);
    expect(gcp.versions.size).toBe(2);
  });

  it.each(["gcp_secret_manager", "encrypted_db"] as const)(
    "rolls back to the persisted %s backend after changing the write backend",
    async (previousBackend) => {
      const gcp = mockGcpRotation();
      if (previousBackend === "gcp_secret_manager") await seedActiveGcpCredential(gcp);
      env.CREDENTIAL_SECRET_STORE_BACKEND =
        previousBackend === "gcp_secret_manager" ? "encrypted_db" : "gcp_secret_manager";
      const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: `rollback-backend-${previousBackend}`,
        body: {
          provider: "privy",
          fields: { appId: APP_ID, appSecret: "backend-rollback-secret" },
        },
      });
      expect(rotated.status).toBe(200);
      const current = credentialResponseSchema.parse(await rotated.json()).data.providerCredential
        .id;
      const rollback = await lifecycleRequest(
        `/provider-credentials/${current}/rollback-rotation`,
        {
          method: "POST",
        }
      );
      expect(rollback.status).toBe(200);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
    }
  );

  it("shared-container cleanup preserves a rotation adopted after a lost COMMIT reply", async () => {
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    const gcp = mockGcpRotation({
      inventory: () =>
        Response.json({
          versions: [...gcp.versions.keys()].map((name) => ({ name, state: "ENABLED" })),
        }),
      beforeAddResponse: async () => {
        vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
          await runTransaction(callback);
          throw new Error("Lost finalization COMMIT response");
        });
      },
    });
    await seedActiveGcpCredential(gcp);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "prototype-shared-commit",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "prototype-new-secret" } },
    });
    expect(response.status).toBe(200);
    const { data } = credentialResponseSchema.parse(await response.json());
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: data.providerCredential.id },
    ]);
    expect(
      await scanGcpCredentialContainers(env, () =>
        createCredentialSecretStore(env, "gcp_secret_manager")
      )
    ).toMatchObject({ cleaned: 0, failed: [] });
    expect(gcp.requests.some(({ url }) => url.endsWith(":destroy"))).toBe(false);
  });

  it("shared-container cleanup fences a cancelled HTTP writer before its late reply", async () => {
    const started = deferred<void>();
    const released = deferred<void>();
    const gcp = mockGcpRotation({
      inventory: () =>
        Response.json({
          versions: [...gcp.versions.keys()].map((name) => ({ name, state: "ENABLED" })),
        }),
      beforeAddResponse: async () => {
        started.resolve();
        await released.promise;
      },
    });
    await seedActiveGcpCredential(gcp);
    const rotation = lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "prototype-shared-cancel",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "prototype-late-secret" } },
    });
    try {
      await started.promise;
      expect(
        (
          await scanGcpCredentialContainers(env, () =>
            createCredentialSecretStore(env, "gcp_secret_manager")
          )
        ).skipped
      ).toBeGreaterThan(0);
      const read = await readConnectionCredential();
      const candidateId = z
        .object({ data: z.object({ rotationCandidate: z.object({ id: z.string() }) }) })
        .parse(await read.json()).data.rotationCandidate.id;
      expect(
        (
          await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
            method: "POST",
          })
        ).status
      ).toBe(200);
      const result = await scanGcpCredentialContainers(
        env,
        () => createCredentialSecretStore(env, "gcp_secret_manager"),
        { now: new Date(Date.now() + 6 * 60_000) }
      );
      expect(result.cleaned).toBe(1);
      expect(
        gcp.requests.some(({ url }) =>
          url.endsWith(`sdp-provider-credentials-${CREDENTIAL_ID}/versions/7:destroy`)
        )
      ).toBe(true);
    } finally {
      released.resolve();
      await rotation;
    }
    expect((await rotation).status).toBe(409);
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
  });

  it("deactivates an unused setup Credential and replays without another lifecycle audit", async () => {
    const credentialId = "pcred_unused_setup";
    const stored = await createCredentialSecretStore(env).write({
      orgId: ORGANIZATION_ID,
      provider: "privy",
      providerCredentialId: credentialId,
      payload: { appId: APP_ID, appSecret: APP_SECRET },
    });
    await new ProviderCredentialStore(getDb(env)).insertCredential({
      id: credentialId,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_A_ID,
      provider: "privy",
      label: "Unused setup",
      scope: "project",
      source: "stored",
      stored,
      credentialFingerprint: await getPrivyProviderAccountFingerprint(APP_ID),
      displayMetadata: {},
      version: 1,
      rotatedFromId: null,
      idempotencyKey: "unused-setup",
      idempotencyFingerprint: "unused-setup-fingerprint",
      createdBy: USER_ID,
    });
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await lifecycleRequest(`/provider-credentials/${credentialId}/deactivate`, {
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { providerCredential: { id: credentialId, status: "deactivated" } },
      });
    }

    expect(
      await getDb(env).queryOne(
        "SELECT status, encrypted_secret_payload FROM provider_credentials WHERE id = ?",
        [credentialId]
      )
    ).toEqual({ status: "deactivated", encrypted_secret_payload: null });
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE resource_id = ? AND action = 'deactivate'",
        [credentialId]
      )
    ).toEqual({ count: 1 });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it.each(["pending", "checking", "failed", "active"])(
    "blocks Credential deactivation while a %s Connection references it, even without active wallets",
    async (status) => {
      const db = getDb(env);
      await db.execute("UPDATE custody_wallets SET status = 'deactivated'");
      await db.execute(
        `UPDATE custody_connections SET status = ?, deactivated_at = NULL,
           last_check_status = CASE ? WHEN 'checking' THEN 'running' WHEN 'failed' THEN 'failed' ELSE 'success' END,
           activated_at = CASE WHEN ? = 'active' THEN activated_at ELSE NULL END WHERE id = ?`,
        [status, status, status, CONNECTION_A_ID]
      );
      const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
        CREDENTIAL_ID,
      ]);
      const providerFetch = vi.fn();
      vi.stubGlobal("fetch", providerFetch);

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(409);
      expect((await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "Credential cannot be deactivated while it is in use",
      });
      expect(
        await db.queryMany(
          `SELECT user_id, resource_id, request_id, status, metadata::jsonb AS metadata
           FROM audit_logs WHERE action = 'blocked_deactivation'`
        )
      ).toEqual([
        {
          user_id: USER_ID,
          resource_id: CREDENTIAL_ID,
          request_id: "req_provider_credential_lifecycle",
          status: "failure",
          metadata: {
            event: "provider_credential_deactivation_blocked",
            provider: "privy",
            scope: "project",
            projectId: PROJECT_A_ID,
            credentialStatus: "active",
            reasonCode: "credential_in_use",
          },
        },
      ]);
      expect(
        await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual(original);
      expect(await db.queryMany("SELECT id FROM audit_logs WHERE action = 'deactivate'")).toEqual(
        []
      );
      expect(providerFetch).not.toHaveBeenCalled();
    }
  );

  it("preserves the Credential refusal and signals when its audit cannot be persisted", async () => {
    const db = getDb(env);
    const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
      CREDENTIAL_ID,
    ]);
    const errorLog = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    await db.execute(
      `ALTER TABLE audit_logs ADD CONSTRAINT sdp_test_fail_credential_refusal_audit
       CHECK (action <> 'blocked_deactivation') NOT VALID`
    );
    try {
      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(409);
      expect((await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "Credential cannot be deactivated while it is in use",
      });
      expect(
        await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual(original);
      expect(await db.queryMany("SELECT id FROM audit_logs")).toEqual([]);
      expect(errorLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "audit_deactivation_refusal_persistence_failed",
          resourceType: "provider_credential",
          resourceId: CREDENTIAL_ID,
          requestId: "req_provider_credential_lifecycle",
          reasonCode: "credential_in_use",
        }),
        "Deactivation refusal was not persisted"
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(APP_SECRET);
    } finally {
      await db.execute(
        "ALTER TABLE audit_logs DROP CONSTRAINT sdp_test_fail_credential_refusal_audit"
      );
    }
  });

  it("keeps a pending child visible and cancelable after its eligible parent is deactivated", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const pending = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-parent-deactivation",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "pending-secret" } },
    });
    expect(pending.status).toBe(200);
    const { data } = credentialResponseSchema.parse(await pending.json());
    const childId = data.providerCredential.id;
    // Prospective walletless history, prepared only in this test fixture.
    const db = getDb(env);
    await db.execute("UPDATE custody_wallets SET status = 'deactivated'");
    await db.execute(
      "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now()"
    );
    providerFetch.mockClear();

    const parent = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
      method: "POST",
    });
    expect(parent.status).toBe(200);
    expect(await parent.json()).toMatchObject({
      data: { providerCredential: { id: CREDENTIAL_ID, status: "deactivated" } },
    });
    const state = await readConnectionCredential();
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "deactivated" },
        rotationCandidate: { id: childId, status: "pending" },
        rollback: null,
      },
    });
    const child = await lifecycleRequest(`/provider-credentials/${childId}/deactivate`, {
      method: "POST",
    });
    expect(child.status).toBe(200);
    expect(await child.json()).toMatchObject({
      data: { providerCredential: { id: childId, status: "deactivated" } },
    });
    expect(await (await readConnectionCredential()).json()).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "deactivated" },
        rotationCandidate: null,
      },
    });
    expect(
      await db.queryMany(
        "SELECT resource_id FROM audit_logs WHERE action = 'deactivate' ORDER BY resource_id"
      )
    ).toEqual([CREDENTIAL_ID, childId].sort().map((resource_id) => ({ resource_id })));
    expect(providerFetch).not.toHaveBeenCalled();
  });

  describe("unreferenced current Credential deactivation", () => {
    beforeEach(async () => {
      // Prospective walletless history; Privy has no supported wallet deactivation command.
      await getDb(env).execute("UPDATE custody_wallets SET status = 'deactivated'");
      await getDb(env).execute(
        "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now()"
      );
    });

    it("refuses deactivation of an initial GCP Credential while its secret is creating", async () => {
      const gcp = mockGcpRotation();
      await seedActiveGcpCredential(gcp);
      const db = getDb(env);
      await db.execute(
        "UPDATE provider_credentials SET status = 'creating', secret_version_ref = NULL WHERE id = ?",
        [CREDENTIAL_ID]
      );
      const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
        CREDENTIAL_ID,
      ]);

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(409);
      expect(
        await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual(original);
      expect(await db.queryMany("SELECT id FROM audit_logs WHERE action = 'deactivate'")).toEqual(
        []
      );
      expect(gcp.requests).toEqual([]);
      expect(
        await db.queryMany(
          `SELECT metadata::jsonb ->> 'reasonCode' AS reason_code
           FROM audit_logs WHERE action = 'blocked_deactivation'`
        )
      ).toEqual([{ reason_code: "invalid_state" }]);
    });

    it("deactivates the active Credential without changing deployment secrets or Connection history", async () => {
      const db = getDb(env);
      const deployment = { ...env };
      const connections = await db.queryMany("SELECT * FROM custody_connections ORDER BY id");
      const providerFetch = vi.fn();
      vi.stubGlobal("fetch", providerFetch);

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { providerCredential: { id: CREDENTIAL_ID, status: "deactivated" } },
      });
      expect(
        await db.queryOne(
          "SELECT status, encrypted_secret_payload FROM provider_credentials WHERE id = ?",
          [CREDENTIAL_ID]
        )
      ).toEqual({ status: "deactivated", encrypted_secret_payload: null });
      expect(await db.queryMany("SELECT * FROM custody_connections ORDER BY id")).toEqual(
        connections
      );
      expect(
        await db.queryOne(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE resource_id = ? AND action = 'deactivate'",
          [CREDENTIAL_ID]
        )
      ).toEqual({ count: 1 });
      expect(env).toEqual(deployment);
      expect(providerFetch).not.toHaveBeenCalled();
    });

    it.each(["failed_validation", "retired"])("preserves %s history", async (status) => {
      const db = getDb(env);
      await db.execute("UPDATE provider_credentials SET status = ? WHERE id = ?", [
        status,
        CREDENTIAL_ID,
      ]);
      const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
        CREDENTIAL_ID,
      ]);
      const providerFetch = vi.fn();
      vi.stubGlobal("fetch", providerFetch);

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(409);
      expect((await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "Credential cannot be deactivated from its current state",
      });
      expect(
        await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual(original);
      expect(await db.queryMany("SELECT id FROM audit_logs WHERE action = 'deactivate'")).toEqual(
        []
      );
      expect(providerFetch).not.toHaveBeenCalled();
      expect(
        await db.queryMany(
          `SELECT metadata::jsonb ->> 'reasonCode' AS reason_code,
                  metadata::jsonb ->> 'credentialStatus' AS credential_status
           FROM audit_logs WHERE action = 'blocked_deactivation'`
        )
      ).toEqual([{ reason_code: "invalid_state", credential_status: status }]);
    });

    it("audits a Credential deactivation refused by a wallet created after preflight", async () => {
      const db = getDb(env);
      const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
        CREDENTIAL_ID,
      ]);
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
        await db.execute("UPDATE custody_wallets SET status = 'active' WHERE id = ?", [
          "cwlt_provider_credential_lifecycle_a",
        ]);
        return transaction(callback);
      });

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(409);
      expect((await response.json()).error).toEqual({
        code: "CONFLICT",
        message: "Credential cannot be deactivated while it is in use",
      });
      expect(
        await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual(original);
      expect(
        await db.queryMany(
          `SELECT resource_id, metadata::jsonb ->> 'reasonCode' AS reason_code
           FROM audit_logs WHERE action = 'blocked_deactivation'`
        )
      ).toEqual([{ resource_id: CREDENTIAL_ID, reason_code: "credential_in_use" }]);
    });

    it.each(["credential", "references"])(
      "audits the deactivation refusal when %s change after admission",
      async (changedTarget) => {
        const db = getDb(env);
        const transaction = db.transaction.bind(db);
        vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
          if (changedTarget === "credential") {
            await db.execute("UPDATE provider_credentials SET status = 'retired' WHERE id = ?", [
              CREDENTIAL_ID,
            ]);
          } else {
            await db.execute(
              "UPDATE custody_connections SET status = 'active', deactivated_at = NULL WHERE id = ?",
              [CONNECTION_A_ID]
            );
          }
          return transaction(callback);
        });

        const response = await lifecycleRequest(
          `/provider-credentials/${CREDENTIAL_ID}/deactivate`,
          { method: "POST" }
        );

        expect(response.status).toBe(409);
        expect((await response.json()).error).toEqual({
          code: "CONFLICT",
          message: "Credential cannot be deactivated from its current state",
        });
        expect(
          await db.queryMany(
            `SELECT resource_id, metadata::jsonb ->> 'reasonCode' AS reason_code,
                    metadata::jsonb ->> 'credentialStatus' AS credential_status
             FROM audit_logs WHERE action = 'blocked_deactivation'`
          )
        ).toEqual([
          {
            resource_id: CREDENTIAL_ID,
            reason_code: "concurrent_change",
            credential_status: changedTarget === "credential" ? "retired" : "active",
          },
        ]);
        expect(await db.queryMany("SELECT id FROM audit_logs WHERE action = 'deactivate'")).toEqual(
          []
        );
      }
    );

    it("returns success with one audit when two deactivations pass preflight together", async () => {
      let started = 0;
      let release = () => {};
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const findSecret = ProviderCredentialStore.prototype.findLifecycleCredentialWithSecret;
      vi.spyOn(
        ProviderCredentialStore.prototype,
        "findLifecycleCredentialWithSecret"
      ).mockImplementation(async function (this: ProviderCredentialStore, ...args) {
        const row = await findSecret.apply(this, args);
        if (++started === 2) release();
        await bothStarted;
        return row;
      });
      const providerFetch = vi.fn();
      vi.stubGlobal("fetch", providerFetch);

      const responses = await Promise.all(
        [0, 1].map(() =>
          lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, { method: "POST" })
        )
      );

      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          data: { providerCredential: { id: CREDENTIAL_ID, status: "deactivated" } },
        });
      }
      expect(
        await getDb(env).queryOne(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE resource_id = ? AND action = 'deactivate'",
          [CREDENTIAL_ID]
        )
      ).toEqual({ count: 1 });
      expect(providerFetch).not.toHaveBeenCalled();
    });

    it("preserves a fresh authorization refusal when a concurrent deactivation has committed", async () => {
      const db = getDb(env);
      const transaction = db.transaction.bind(db);
      const providerFetch = vi.fn();
      vi.stubGlobal("fetch", providerFetch);
      vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
        // The first request has passed preflight; another authorized request wins.
        const winner = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
          method: "POST",
        });
        expect(winner.status).toBe(200);
        await db.execute("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", [
          PROJECT_A_ID,
          USER_ID,
        ]);
        return transaction(callback);
      });

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
        method: "POST",
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: "FORBIDDEN", message: "Requested project is not accessible" },
      });
      expect(
        await db.queryOne("SELECT status FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
      ).toEqual({ status: "deactivated" });
      expect(
        await db.queryOne(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE resource_id = ? AND action = 'deactivate'",
          [CREDENTIAL_ID]
        )
      ).toEqual({ count: 1 });
      expect(providerFetch).not.toHaveBeenCalled();
      expect(
        await db.queryMany("SELECT id FROM audit_logs WHERE action = 'blocked_deactivation'")
      ).toEqual([]);
    });

    it.each(["database failure", "membership loss"])(
      "preserves Credential and secret when %s occurs after preflight",
      async (fault) => {
        const db = getDb(env);
        const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
          CREDENTIAL_ID,
        ]);
        if (fault === "database failure") {
          const transaction = db.transaction.bind(db);
          vi.spyOn(db, "transaction").mockImplementationOnce((callback) =>
            transaction(async (tx) => {
              await callback(tx);
              await tx.execute("SELECT 1 / 0");
            })
          );
        } else {
          const lockProjects = ProviderCredentialStore.prototype.lockAuthorizedProjects;
          vi.spyOn(
            ProviderCredentialStore.prototype,
            "lockAuthorizedProjects"
          ).mockImplementationOnce(async function (this: ProviderCredentialStore, ...args) {
            await db.execute("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", [
              PROJECT_A_ID,
              USER_ID,
            ]);
            return lockProjects.apply(this, args);
          });
        }
        const providerFetch = vi.fn();
        vi.stubGlobal("fetch", providerFetch);

        const response = await lifecycleRequest(
          `/provider-credentials/${CREDENTIAL_ID}/deactivate`,
          { method: "POST" }
        );

        expect(response.status).toBe(fault === "database failure" ? 503 : 403);
        expect(
          await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
        ).toEqual(original);
        expect(await db.queryMany("SELECT id FROM audit_logs WHERE action = 'deactivate'")).toEqual(
          []
        );
        expect(providerFetch).not.toHaveBeenCalled();
      }
    );
  });

  it("retries failed GCP root destruction at its container scan and preserves its live child", async () => {
    const options = { privyStatuses: [200, 503], destroyFailure: true };
    const gcp = mockGcpRotation(options);
    const secretRef = await seedActiveGcpCredential(gcp);
    const canonicalRef = secretRef.replace("projects/sdp-lifecycle-test/", "projects/1234567890/");
    const rotation = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-gcp-root-deactivation",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "live-child-secret" } },
    });
    expect(rotation.status).toBe(200);
    const childId = credentialResponseSchema.parse(await rotation.json()).data.providerCredential
      .id;
    const secrets = () => createCredentialSecretStore(env, "gcp_secret_manager");
    expect(await scanGcpCredentialContainers(env, secrets)).toMatchObject({
      scanned: [secretRef],
      cleaned: 0,
      failed: [],
    });
    // Prospective walletless history, prepared only in this test fixture.
    const db = getDb(env);
    await db.execute("UPDATE custody_wallets SET status = 'deactivated'");
    await db.execute(
      "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now()"
    );

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/deactivate`, {
      method: "POST",
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      data: { providerCredential: { id: CREDENTIAL_ID, status: "deactivated" } },
    });
    expect(JSON.stringify(body)).not.toContain(secretRef);
    expect(
      await db.queryOne(
        `SELECT status, secret_retention_expires_at::timestamptz <= clock_timestamp() AS due,
           secret_next_scan_at > clock_timestamp() AS scheduled
         FROM provider_credentials WHERE id = ?`,
        [CREDENTIAL_ID]
      )
    ).toEqual({ status: "deactivated", due: true, scheduled: true });
    expect(await cleanupRetiredProviderCredentialSecrets(env)).toEqual({
      cleaned: 0,
      skipped: 0,
      failed: 0,
    });
    const destruction = {
      url: `https://gcp-lifecycle.test/v1/${canonicalRef}/versions/1:destroy`,
      method: "POST",
    };
    expect(gcp.requests.filter(({ url }) => url.endsWith(":destroy"))).toEqual([destruction]);

    options.destroyFailure = false;
    expect(
      await scanGcpCredentialContainers(env, secrets, { now: new Date(Date.now() + 6 * 60_000) })
    ).toMatchObject({ scanned: [secretRef], cleaned: 1, failed: [] });
    expect(gcp.requests.filter(({ url }) => url.endsWith(":destroy"))).toEqual([
      destruction,
      destruction,
    ]);
    const secretStore = secrets();
    expect(
      await required(secretStore.listVersions).call(secretStore, { secretRef, liveOnly: true })
    ).toMatchObject({
      versions: [{ secretVersionRef: `${canonicalRef}/versions/7`, state: "ENABLED" }],
    });
    expect(
      await db.queryOne(
        "SELECT status, secret_retention_expires_at FROM provider_credentials WHERE id = ?",
        [CREDENTIAL_ID]
      )
    ).toEqual({ status: "deactivated", secret_retention_expires_at: null });
    expect(await (await readConnectionCredential()).json()).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "deactivated" },
        rotationCandidate: { id: childId, status: "pending" },
      },
    });
  });

  it.each([
    ["actor", `metered:credential-rotation:org:${ORGANIZATION_ID}:user:${USER_ID}`, 5],
    ["organization", `metered:credential-rotation:org:${ORGANIZATION_ID}`, 20],
  ] as const)(
    "refuses rotation before provider calls when the %s quota is exhausted",
    async (_scope, quotaKey, used) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      await seedRateLimit(env, quotaKey, used);
      const providerFetch = vi.fn().mockResolvedValue(Response.json({ data: [] }));
      vi.stubGlobal("fetch", providerFetch);

      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: "rotate-quota-exhausted",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });

      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).not.toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(providerFetch).not.toHaveBeenCalled();
      const state = await readConnectionCredential();
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({
        data: { providerCredential: { id: CREDENTIAL_ID }, rotationCandidate: null },
      });
    }
  );

  it.each(["complete-rotation", "rollback", "deactivate"])(
    "refuses %s before provider calls or state changes when its quota is exhausted",
    async (action) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const providerFetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockImplementation(() =>
          Promise.resolve(
            action === "rollback"
              ? Response.json({ data: [] })
              : new Response(null, { status: 503 })
          )
        );
      vi.stubGlobal("fetch", providerFetch);
      const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: "rotate-before-quota-test",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });
      expect(rotated.status).toBe(200);
      const { data } = credentialResponseSchema.parse(await rotated.json());
      const before = await (await readConnectionCredential()).json();
      const quota = action === "complete-rotation" ? "credential-rotation" : "credential-recovery";
      await seedRateLimit(env, `metered:${quota}:org:${ORGANIZATION_ID}`, 20);
      providerFetch.mockClear();

      const response = await lifecycleRequest(
        `/provider-credentials/${data.providerCredential.id}/${action === "rollback" ? "rollback-rotation" : action}`,
        { method: "POST" }
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(providerFetch).not.toHaveBeenCalled();
      const after = await (await readConnectionCredential()).json();
      expect(after.data).toEqual(before.data);
    }
  );

  it("returns the exact credential and complete authorized impact", async () => {
    const response = await readConnectionCredential();

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({
      providerCredential: { id: CREDENTIAL_ID, status: "active", source: "stored" },
      rotationCandidate: null,
      impact: {
        projects: [{ id: PROJECT_A_ID, name: DEFAULT_PROJECT_NAME.sandbox }],
        connections: [{ id: CONNECTION_A_ID, projectId: PROJECT_A_ID }],
      },
      rollback: null,
    });
    expect(JSON.stringify(body)).not.toContain(APP_SECRET);
  });

  it("hides a foreign-project credential before inspecting its lifecycle", async () => {
    const credentialId = "pcred_foreign_project_root";
    await insertTestStoredProviderCredential(getDb(env), {
      id: credentialId,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_B_ID,
      provider: "privy",
      label: "Foreign Privy",
      stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "foreign-ciphertext" },
      credentialFingerprint: await getPrivyProviderAccountFingerprint(APP_ID),
      displayMetadata: {},
      status: "active",
      credentialVersion: 1,
      rotatedFromProviderCredentialId: null,
      lastValidatedAt: null,
      deactivatedAt: null,
      createdBy: USER_ID,
    });
    const db = getDb(env);
    const foreign = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
      credentialId,
    ]);
    const secretLookup = vi.spyOn(
      ProviderCredentialStore.prototype,
      "findLifecycleCredentialWithSecret"
    );
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(
      `/provider-credentials/${credentialId}/complete-rotation`,
      { method: "POST" }
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(secretLookup).not.toHaveBeenCalled();
    expect(providerFetch).not.toHaveBeenCalled();
    expect(
      await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [credentialId])
    ).toEqual(foreign);
  });

  it("rotates the referencing connection after one continuity check", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-shared-credential",
      body: { provider: "privy", fields: { appId: `  ${APP_ID}  `, appSecret: "new-secret" } },
    });

    expect(response.status).toBe(200);
    const raw = await response.json();
    expect(JSON.stringify(raw)).not.toContain("new-secret");
    expect(JSON.stringify(raw)).not.toContain(APP_ID);
    const body = credentialResponseSchema.parse(raw);
    expect(body.data).toMatchObject({
      providerCredential: { status: "active" },
      rotation: { status: "success" },
    });
    expect(body.data.providerCredential.id).not.toBe(CREDENTIAL_ID);
    expect(
      await getDb(env).queryOne(
        "SELECT credential_fingerprint FROM provider_credentials WHERE id = ?",
        [body.data.providerCredential.id]
      )
    ).toEqual({
      credential_fingerprint:
        "sha256:0ddf6bd515ebb9a62bde2689daa7c68038f98c2ad68b678ba6ad0dca02946df2",
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);

    const auditRows = await getDb(env).queryMany<{ metadata: string; user_id: string }>(
      "SELECT metadata, user_id FROM audit_logs ORDER BY ledger_sequence"
    );
    const auditMetadataSchema = z.object({
      event: z.string().optional(),
      fromProviderCredentialId: z.string().optional(),
      toProviderCredentialId: z.string().optional(),
      connectionIds: z.array(z.string()).optional(),
      projectIds: z.array(z.string()).optional(),
      auditIntentId: z.string().optional(),
    });
    const metadata = auditRows.map((row) => auditMetadataSchema.parse(JSON.parse(row.metadata)));
    expect(
      metadata.filter((row) => row.event === "provider_credential_rotation_submitted")
    ).toHaveLength(1);
    expect(metadata.filter((row) => row.event === "provider_credential_rotated")).toEqual([
      expect.objectContaining({
        fromProviderCredentialId: CREDENTIAL_ID,
        toProviderCredentialId: body.data.providerCredential.id,
        connectionIds: [CONNECTION_A_ID],
        projectIds: [PROJECT_A_ID],
        auditIntentId: expect.any(String),
      }),
    ]);
    expect(auditRows.every((row) => row.user_id === USER_ID)).toBe(true);
    for (const secret of [
      APP_SECRET,
      "new-secret",
      APP_ID,
      "encryptedSecretPayload",
      "Authorization",
    ]) {
      expect(JSON.stringify(auditRows)).not.toContain(secret);
    }

    const rows = await getDb(env).queryMany<{
      id: string;
      status: string;
      secret_retention_expires_at: string | null;
    }>(
      `SELECT id, status, secret_retention_expires_at
       FROM provider_credentials
       ORDER BY credential_version, id`
    );
    expect(rows).toEqual([
      expect.objectContaining({
        id: CREDENTIAL_ID,
        status: "retired",
        secret_retention_expires_at: expect.any(String),
      }),
      expect.objectContaining({
        id: body.data.providerCredential.id,
        status: "active",
        secret_retention_expires_at: null,
      }),
    ]);
    expect(
      await getDb(env).queryMany<{ provider_credential_id: string }>(
        `SELECT provider_credential_id FROM custody_connections ORDER BY id`
      )
    ).toEqual([{ provider_credential_id: body.data.providerCredential.id }]);
  });

  it("rolls back the whole cutover when retiring the predecessor fails", async () => {
    const logger = getLogger();
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const db = getDb(env);
    await db.execute(
      `ALTER TABLE provider_credentials
       ADD CONSTRAINT sdp_test_fail_provider_credential_retirement
       CHECK (status <> 'retired') NOT VALID`
    );

    try {
      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: "rotate-retirement-write-failure",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });

      expect(response.status).toBe(409);
      expect(errorLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sdp_api_credential_lifecycle_failure",
          stage: "rotation_commit",
          organization_id: ORGANIZATION_ID,
          request_id: "req_provider_credential_lifecycle",
          error_code: "23514",
        }),
        "sdp_api_credential_lifecycle_failure"
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("new-secret");
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
        "sdp_test_fail_provider_credential_retirement"
      );
      expect(providerFetch).toHaveBeenCalledTimes(2);
      expect(
        await db.queryMany<{
          id: string;
          status: string;
          rotated_from_provider_credential_id: string | null;
        }>(
          `SELECT id, status, rotated_from_provider_credential_id
           FROM provider_credentials
           ORDER BY credential_version, id`
        )
      ).toEqual([
        {
          id: CREDENTIAL_ID,
          status: "active",
          rotated_from_provider_credential_id: null,
        },
        expect.objectContaining({
          status: "pending",
          rotated_from_provider_credential_id: CREDENTIAL_ID,
        }),
      ]);
      expect(
        await db.queryMany<{ id: string; provider_credential_id: string }>(
          `SELECT id, provider_credential_id
           FROM custody_connections
           ORDER BY id`
        )
      ).toEqual([{ id: CONNECTION_A_ID, provider_credential_id: CREDENTIAL_ID }]);
    } finally {
      await db.execute(
        `ALTER TABLE provider_credentials
         DROP CONSTRAINT sdp_test_fail_provider_credential_retirement`
      );
    }
  });

  it("does not create a GCP secret when reserving the rotation candidate fails", async () => {
    env.CREDENTIAL_SECRET_STORE_BACKEND = "gcp_secret_manager";
    env.GCP_SECRET_MANAGER_PROJECT_ID = "sdp-lifecycle-test";
    env.GCP_SECRET_MANAGER_SECRET_PREFIX = "sdp-provider-credentials";
    env.GCP_SECRET_MANAGER_API_BASE_URL = "https://gcp-lifecycle.test";
    const requests: Array<{ url: string; method: string }> = [];
    let secretRef: string | undefined;
    let versionRef: string | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({ url: url.href, method });
      if (url.hostname === "metadata.google.internal") {
        return url.pathname.endsWith("/numeric-project-id")
          ? new Response("1234567890")
          : Response.json({ access_token: "gcp-sensitive-token", expires_in: 300 });
      }
      if (url.hostname === "api.privy.io") return Response.json({ data: [] });
      if (url.hostname !== "gcp-lifecycle.test") throw new Error("Unexpected provider request");
      const secretId = url.searchParams.get("secretId");
      if (secretId) {
        secretRef = `projects/1234567890/secrets/${secretId}`;
        return Response.json({ name: secretRef });
      }
      if (url.pathname.endsWith(":addVersion")) {
        if (!secretRef) throw new Error("Version requested before secret creation");
        versionRef = `${secretRef}/versions/7`;
        return Response.json({ name: versionRef });
      }
      if (url.pathname === `/v1/${versionRef}:destroy`) {
        return Response.json({ name: versionRef, state: "DESTROYED" });
      }
      if (url.pathname === `/v1/${versionRef}` && method === "GET") {
        return Response.json({ name: versionRef, state: "ENABLED" });
      }
      throw new Error("Unexpected GCP request");
    };
    vi.stubGlobal("fetch", fetcher);
    const logger = getLogger();
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const db = getDb(env);
    const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
      CREDENTIAL_ID,
    ]);
    await db.execute(
      `ALTER TABLE provider_credentials ADD CONSTRAINT sdp_test_fail_gcp_rotation_insert
         CHECK (credential_version = 1) NOT VALID`
    );
    try {
      await expect(
        lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
          method: "POST",
          key: "rotate-gcp-insert-rollback",
          body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-gcp-secret" } },
        })
      ).rejects.toMatchObject({ code: "23514" });
      expect(versionRef).toBeUndefined();
      expect(requests.filter((request) => request.method === "POST")).toEqual([]);
      expect(await db.queryMany("SELECT * FROM provider_credentials")).toEqual([original]);
      expect(
        await db.queryMany<{ provider_credential_id: string }>(
          "SELECT provider_credential_id FROM custody_connections ORDER BY id"
        )
      ).toEqual([{ provider_credential_id: CREDENTIAL_ID }]);
      const orphanLogs = errorLog.mock.calls.filter(
        (call) => call[1] === "provider_credential_orphan_risk"
      );
      expect(orphanLogs).toHaveLength(0);
      const logs = JSON.stringify(errorLog.mock.calls);
      for (const sensitive of [
        "new-gcp-secret",
        "gcp-sensitive-token",
        "sensitive-upstream-cleanup-detail",
        "projects/1234567890/secrets/",
      ]) {
        expect(logs).not.toContain(sensitive);
      }
    } finally {
      await db.execute(
        "ALTER TABLE provider_credentials DROP CONSTRAINT sdp_test_fail_gcp_rotation_insert"
      );
    }
  });

  it("exposes an in-flight GCP candidate without permitting a second writer or completion", async () => {
    const started = deferred<void>();
    const released = deferred<void>();
    const gcp = mockGcpRotation({
      beforeAddResponse: async () => {
        started.resolve();
        await released.promise;
      },
    });
    const request = {
      method: "POST" as const,
      key: "rotate-gcp-in-flight",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "in-flight-secret" } },
    };
    const rotation = lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request);
    try {
      await started.promise;
      const read = await readConnectionCredential();
      expect(read.status).toBe(200);
      const body = z
        .object({
          data: z.object({
            rotationCandidate: z.object({ id: z.string(), status: z.literal("creating") }),
          }),
        })
        .parse(await read.json());
      const candidateId = body.data.rotationCandidate.id;
      expect(
        (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
      ).toBe(503);
      expect(
        (
          await lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
            method: "POST",
          })
        ).status
      ).toBe(503);
      expect(
        (
          await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
            ...request,
            key: "rotate-gcp-other-key",
          })
        ).status
      ).toBe(409);
      expect(gcp.requests.filter(({ url }) => url.endsWith(":addVersion"))).toHaveLength(1);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
    } finally {
      released.resolve();
      await rotation;
    }
    expect((await rotation).status).toBe(200);
  });

  it.each(["create", "lost_response"] as const)(
    "retains cleanup work when GCP fails at %s",
    async (writeFailure) => {
      const gcp = mockGcpRotation({ writeFailure });
      const request = {
        method: "POST" as const,
        key: `rotate-gcp-${writeFailure}`,
        body: {
          provider: "privy",
          fields: { appId: APP_ID, appSecret: "failed-gcp-write-secret" },
        },
      };
      const response = await lifecycleRequest(
        `/provider-credentials/${CREDENTIAL_ID}/rotate`,
        request
      );
      expect(response.status).toBe(503);
      const rows = await getDb(env).queryMany<{
        id: string;
        status: string;
        last_failure_code: string | null;
        secret_ref: string | null;
        secret_version_ref: string | null;
        secret_retention_expires_at: string | null;
      }>(
        "SELECT id, status, last_failure_code, secret_ref, secret_version_ref, secret_retention_expires_at FROM provider_credentials ORDER BY credential_version"
      );
      expect(rows).toEqual([
        expect.objectContaining({
          id: CREDENTIAL_ID,
          status: "active",
          secret_retention_expires_at: null,
        }),
        expect.objectContaining({
          status: "deactivated",
          last_failure_code: "secret_creation_abandoned",
          secret_ref: expect.stringContaining("/secrets/sdp-provider-credentials-"),
          secret_version_ref: null,
          secret_retention_expires_at: expect.any(String),
        }),
      ]);
      const failedCandidate = rows[1];
      if (!failedCandidate) throw new Error("Missing failed rotation candidate");
      const submissionAttempts = await lifecycleAuditAttempts("submit");
      expect(submissionAttempts).toEqual([
        {
          intent_id: expect.any(String),
          credential_id: failedCandidate.id,
          user_id: USER_ID,
          request_id: "req_provider_credential_lifecycle",
          intent_event: "provider_credential_rotation_submission_started",
          outcome_event: "provider_credential_rotation_submission_failed",
          outcome_status: "failure",
          failure_code: null,
        },
      ]);
      expect(gcp.versions.size).toBe(writeFailure === "lost_response" ? 1 : 0);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
      const writesBeforeReplay = gcp.requests.filter(({ method }) => method === "POST");
      expect(
        (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
      ).toBe(409);
      expect(gcp.requests.filter(({ method }) => method === "POST")).toEqual(writesBeforeReplay);
      expect(gcp.requests.some(({ url }) => url.endsWith(":destroy"))).toBe(false);
      expect(await lifecycleAuditAttempts("submit")).toEqual(submissionAttempts);
    }
  );

  it("retains and destroys the acknowledged rotation version after SQL rejects finalization", async () => {
    const gcp = mockGcpRotation();
    const db = getDb(env);
    await db.execute(
      `ALTER TABLE provider_credentials ADD CONSTRAINT sdp_test_fail_gcp_finalization
       CHECK (credential_version = 1 OR status IN ('creating', 'deactivated')) NOT VALID`
    );
    try {
      await expect(
        lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
          method: "POST",
          key: "rotate-gcp-finalization-sql-failure",
          body: {
            provider: "privy",
            fields: { appId: APP_ID, appSecret: "sql-rejected-gcp-secret" },
          },
        })
      ).rejects.toMatchObject({ code: "23514" });
      expect(gcp.versions.size).toBe(1);
      expect(
        await db.queryOne(
          "SELECT status, last_failure_code, secret_version_ref, secret_retention_expires_at FROM provider_credentials WHERE rotated_from_provider_credential_id = ?",
          [CREDENTIAL_ID]
        )
      ).toEqual({
        status: "deactivated",
        last_failure_code: "secret_creation_abandoned",
        secret_version_ref: firstPersistedGcpVersionRef(gcp),
        secret_retention_expires_at: expect.any(String),
      });
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
      expect(gcp.requests.some(({ url }) => url.endsWith(":destroy"))).toBe(false);
      await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
        cleaned: 1,
        failed: 0,
      });
      expect(gcp.requests.filter(({ url }) => url.endsWith(":destroy"))).toEqual([
        {
          url: `https://gcp-lifecycle.test/v1/${firstPersistedGcpVersionRef(gcp)}:destroy`,
          method: "POST",
        },
      ]);
    } finally {
      await db.execute(
        "ALTER TABLE provider_credentials DROP CONSTRAINT sdp_test_fail_gcp_finalization"
      );
    }
  });

  it("keeps a GCP candidate cancelled when its late write response arrives", async () => {
    const started = deferred<void>();
    const released = deferred<void>();
    const gcp = mockGcpRotation({
      beforeAddResponse: async () => {
        started.resolve();
        await released.promise;
      },
    });
    const request = {
      method: "POST" as const,
      key: "rotate-gcp-cancel-creating",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "late-gcp-write-secret" } },
    };
    const rotation = lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request);
    let candidateId: string | undefined;
    try {
      await started.promise;
      const read = await readConnectionCredential();
      candidateId = z
        .object({ data: z.object({ rotationCandidate: z.object({ id: z.string() }) }) })
        .parse(await read.json()).data.rotationCandidate.id;
      const cancelled = await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
        method: "POST",
      });
      expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toMatchObject({
        data: { providerCredential: { id: candidateId, status: "deactivated" } },
      });
    } finally {
      released.resolve();
      await rotation;
    }
    expect((await rotation).status).toBe(409);
    expect(
      await getDb(env).queryOne(
        "SELECT status, last_failure_code, secret_version_ref, secret_retention_expires_at FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({
      status: "deactivated",
      last_failure_code: "secret_creation_abandoned",
      secret_version_ref: firstPersistedGcpVersionRef(gcp),
      secret_retention_expires_at: expect.any(String),
    });
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
    expect(gcp.requests.filter(({ url }) => new URL(url).hostname === "api.privy.io")).toHaveLength(
      1
    );
    expect(
      (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
    ).toBe(409);
    expect(gcp.requests.filter(({ url }) => url.endsWith(":addVersion"))).toHaveLength(1);
  });

  it("reopens legacy absence metadata when a cancelled writer acknowledges its version", async () => {
    const db = getDb(env);
    let candidateId = "";
    const gcp = mockGcpRotation({
      beforeAddResponse: async () => {
        const candidate = await db.queryOne<{ id: string }>(
          "SELECT id FROM provider_credentials WHERE status = 'creating'"
        );
        if (!candidate) throw new Error("Missing creating candidate");
        candidateId = candidate.id;
        await new ProviderCredentialStore(db).abandonCredentialCreation({
          organizationId: ORGANIZATION_ID,
          credentialId: candidateId,
        });
        await db.execute(
          `UPDATE provider_credentials SET secret_retention_expires_at = NULL,
        secret_cleanup_outcome = 'assumed_absent', secret_cleanup_absent_since = '2000-01-01T00:00:00.000Z'
        WHERE id = ?`,
          [candidateId]
        );
      },
    });
    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "legacy-absence-ack",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "late-known-secret" } },
    });
    expect(response.status).toBe(409);
    expect(
      await db.queryOne(
        "SELECT secret_version_ref, secret_cleanup_outcome, secret_cleanup_absent_since FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({
      secret_version_ref: firstPersistedGcpVersionRef(gcp),
      secret_cleanup_outcome: null,
      secret_cleanup_absent_since: null,
    });
    await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
      cleaned: 1,
      failed: 0,
    });
    expect(
      await db.queryOne(
        "SELECT secret_retention_expires_at FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({ secret_retention_expires_at: null });
  });

  it.each([
    { privyStatus: 200, status: "active" },
    { privyStatus: 503, status: "pending" },
  ])(
    "preserves an adopted GCP candidate after a lost finalization COMMIT ($status)",
    async ({ privyStatus, status }) => {
      const db = getDb(env);
      const runTransaction = db.transaction.bind(db);
      const gcp = mockGcpRotation({
        privyStatuses: [200, privyStatus],
        beforeAddResponse: async () => {
          vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
            await runTransaction(callback);
            throw new Error("Lost finalization COMMIT response");
          });
        },
      });
      const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: `rotate-gcp-adopted-${status}`,
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "adopted-gcp-secret" } },
      });
      expect(response.status).toBe(200);
      const { data } = credentialResponseSchema.parse(await response.json());
      expect(await lifecycleAuditAttempts("submit")).toEqual([
        {
          intent_id: expect.any(String),
          credential_id: data.providerCredential.id,
          user_id: USER_ID,
          request_id: "req_provider_credential_lifecycle",
          intent_event: "provider_credential_rotation_submission_started",
          outcome_event: "provider_credential_rotation_submitted",
          outcome_status: "success",
          failure_code: null,
        },
      ]);
      expect(await lifecycleAuditAttempts("rotate")).toEqual([
        {
          intent_id: expect.any(String),
          credential_id: data.providerCredential.id,
          user_id: USER_ID,
          request_id: "req_provider_credential_lifecycle",
          intent_event: "provider_credential_rotation_started",
          outcome_event:
            privyStatus === 200
              ? "provider_credential_rotated"
              : "provider_credential_rotation_retry_unknown",
          outcome_status: privyStatus === 200 ? "success" : "failure",
          failure_code: privyStatus === 200 ? null : "provider_response_unknown",
        },
      ]);
      expect(
        await db.queryOne(
          "SELECT status, secret_version_ref, secret_retention_expires_at FROM provider_credentials WHERE id = ?",
          [data.providerCredential.id]
        )
      ).toEqual({
        status,
        secret_version_ref: firstPersistedGcpVersionRef(gcp),
        secret_retention_expires_at: null,
      });
      const currentId = status === "active" ? data.providerCredential.id : CREDENTIAL_ID;
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: currentId },
      ]);
      expect(gcp.requests.some(({ url }) => url.endsWith(":destroy"))).toBe(false);
      expect(gcp.requests.filter(({ url }) => url.endsWith(":addVersion"))).toHaveLength(1);
    }
  );

  it.each([true, false])(
    "retains GCP ownership when finalization reconciliation is unavailable (committed: %s)",
    async (committed) => {
      const db = getDb(env);
      const runTransaction = db.transaction.bind(db);
      const lostCommit = new Error("Lost finalization COMMIT response");
      const gcp = mockGcpRotation({
        beforeAddResponse: async () => {
          vi.spyOn(db, "transaction")
            .mockImplementationOnce(async (callback) => {
              if (committed) await runTransaction(callback);
              else
                await expect(
                  runTransaction(async (tx) => {
                    await callback(tx);
                    throw lostCommit;
                  })
                ).rejects.toBe(lostCommit);
              throw lostCommit;
            })
            .mockRejectedValueOnce(new Error("Reconciliation database unavailable"));
        },
      });
      const request = {
        method: "POST" as const,
        key: `rotate-gcp-unknown-${committed}`,
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "uncertain-gcp-secret" } },
      };
      expect(
        (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
      ).toBe(503);
      const candidate = await db.queryOne<{ id: string }>(
        "SELECT id, status, secret_version_ref, last_failure_code FROM provider_credentials WHERE rotated_from_provider_credential_id = ?",
        [CREDENTIAL_ID]
      );
      if (!candidate) throw new Error("Missing uncertain rotation candidate");
      expect(candidate).toEqual({
        id: expect.any(String),
        status: committed ? "pending" : "creating",
        secret_version_ref: committed ? firstPersistedGcpVersionRef(gcp) : null,
        last_failure_code: null,
      });
      const submissionAttempts = await lifecycleAuditAttempts("submit");
      expect(submissionAttempts).toEqual([
        {
          intent_id: expect.any(String),
          credential_id: candidate.id,
          user_id: USER_ID,
          request_id: "req_provider_credential_lifecycle",
          intent_event: "provider_credential_rotation_submission_started",
          outcome_event: null,
          outcome_status: null,
          failure_code: null,
        },
      ]);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
      expect(gcp.requests.some(({ url }) => url.endsWith(":destroy"))).toBe(false);
      const replay = await lifecycleRequest(
        `/provider-credentials/${CREDENTIAL_ID}/rotate`,
        request
      );
      expect(replay.status).toBe(committed ? 200 : 503);
      expect(gcp.requests.filter(({ url }) => url.endsWith(":addVersion"))).toHaveLength(1);
      expect(await lifecycleAuditAttempts("submit")).toEqual(submissionAttempts);
    }
  );

  it("never writes GCP after losing the reservation COMMIT acknowledgement", async () => {
    const gcp = mockGcpRotation();
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw new Error("Lost reservation COMMIT response");
    });
    const request = {
      method: "POST" as const,
      key: "rotate-gcp-unknown-reservation",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "unwritten-gcp-secret" } },
    };
    expect(
      (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
    ).toBe(503);
    const candidate = await db.queryOne<{ id: string }>(
      "SELECT id, status, secret_version_ref FROM provider_credentials WHERE rotated_from_provider_credential_id = ?",
      [CREDENTIAL_ID]
    );
    if (!candidate) throw new Error("Missing creating rotation candidate");
    expect(candidate).toEqual({
      id: expect.any(String),
      status: "creating",
      secret_version_ref: null,
    });
    const submissionAttempts = await lifecycleAuditAttempts("submit");
    expect(submissionAttempts).toEqual([
      {
        intent_id: expect.any(String),
        credential_id: candidate.id,
        user_id: USER_ID,
        request_id: "req_provider_credential_lifecycle",
        intent_event: "provider_credential_rotation_submission_started",
        outcome_event: null,
        outcome_status: null,
        failure_code: null,
      },
    ]);
    expect(
      (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
    ).toBe(503);
    expect(gcp.requests.filter(({ method }) => method === "POST")).toEqual([]);
    expect(gcp.versions.size).toBe(0);
    expect(await lifecycleAuditAttempts("submit")).toEqual(submissionAttempts);
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
  });

  it("rejects only the candidate when Privy rejects the new credentials after accepting the preflight", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-invalid-credential",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "invalid-secret" } },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        providerCredential: { status: "failed_validation" },
        rotation: { status: "failed", code: "invalid_credentials" },
      },
    });
    expect(
      await getDb(env).queryMany<{ id: string; status: string }>(
        "SELECT id, status FROM provider_credentials ORDER BY credential_version, id"
      )
    ).toEqual([
      { id: CREDENTIAL_ID, status: "active" },
      expect.objectContaining({ status: "failed_validation" }),
    ]);
    expect(
      await getDb(env).queryMany<{ provider_credential_id: string }>(
        "SELECT provider_credential_id FROM custody_connections ORDER BY id"
      )
    ).toEqual([{ provider_credential_id: CREDENTIAL_ID }]);
  });

  it("keeps the current credential and writes no candidate when Privy rejects the rotation", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: "missing_or_invalid_privy_app_id" }, { status: 400 })
      );
    vi.stubGlobal("fetch", providerFetch);
    const db = getDb(env);
    const before = await db.queryMany("SELECT * FROM provider_credentials ORDER BY id");

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-preflight-rejected",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rejected-secret" } },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "BAD_REQUEST",
        message:
          "The provider rejected these credentials. Check the credential fields, then connect again.",
        details: { reason: "invalid_credentials" },
      },
      meta: { requestId: "req_provider_credential_lifecycle" },
    });
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(await db.queryMany("SELECT * FROM provider_credentials ORDER BY id")).toEqual(before);
    expect(await lifecycleAuditAttempts("submit")).toEqual([]);
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
  });

  it("audits a rejected rotation once across replays", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", providerFetch);
    const request = {
      method: "POST" as const,
      key: "rotate-rejected-audit",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "invalid-secret" } },
    };
    const response = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      request
    );
    expect(response.status).toBe(200);
    const events = await rotationFailureEvents();
    expect(events).toEqual([
      { resource_id: expect.any(String), status: "failure", failure_code: "invalid_credentials" },
    ]);

    const replay = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request);
    expect(replay.status).toBe(200);
    expect(await rotationFailureEvents()).toEqual(events);
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a valid credential for a different Privy account without changing the current credential", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const db = getDb(env);
    const original = await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [
      CREDENTIAL_ID,
    ]);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-different-privy-account",
      body: {
        provider: "privy",
        fields: { appId: "different-privy-app", appSecret: "valid-other-secret" },
      },
    });

    expect(response.status).toBe(200);
    const body = credentialResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      data: {
        providerCredential: { status: "failed_validation" },
        rotation: { status: "failed", code: "provider_account_mismatch" },
      },
    });
    expect(body.data.providerCredential.id).not.toBe(CREDENTIAL_ID);
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(
      await db.queryOne("SELECT * FROM provider_credentials WHERE id = ?", [CREDENTIAL_ID])
    ).toEqual(original);
    expect(
      await db.queryMany<{ id: string; provider_credential_id: string }>(
        "SELECT id, provider_credential_id FROM custody_connections ORDER BY id"
      )
    ).toEqual([{ id: CONNECTION_A_ID, provider_credential_id: CREDENTIAL_ID }]);
    expect(
      z
        .object({
          status: z.enum(PROVIDER_CREDENTIAL_STATUSES),
          last_failure_code: z.string().nullable(),
          rotated_from_provider_credential_id: z.string().nullable(),
          encrypted_secret_payload: z.string().nullable(),
          credential_fingerprint: z.string().nullable(),
        })
        .strict()
        .parse(
          await db.queryOne(
            `SELECT status, last_failure_code, rotated_from_provider_credential_id,
                    encrypted_secret_payload, credential_fingerprint
             FROM provider_credentials WHERE id = ?`,
            [body.data.providerCredential.id]
          )
        )
    ).toEqual({
      status: "failed_validation",
      last_failure_code: "provider_account_mismatch",
      rotated_from_provider_credential_id: CREDENTIAL_ID,
      encrypted_secret_payload: null,
      credential_fingerprint:
        "sha256:cb2123b7f6ae2161a01f74827ef458aadaf97df14cb10de7506fe2251b38881f",
    });
    expect(await rotationFailureEvents()).toEqual([
      {
        resource_id: body.data.providerCredential.id,
        status: "failure",
        failure_code: "provider_account_mismatch",
      },
    ]);
  });

  it("emits one rejection outcome when two completions reject the same candidate", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const pending = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-concurrent-rejection",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rejected-secret" } },
    });
    const { data } = credentialResponseSchema.parse(await pending.json());
    const candidateId = data.providerCredential.id;
    let checksStarted = 0;
    let releaseChecks = () => {};
    const bothChecking = new Promise<void>((resolve) => {
      releaseChecks = resolve;
    });
    providerFetch.mockImplementation(async () => {
      if (++checksStarted === 2) releaseChecks();
      await bothChecking;
      return new Response(null, { status: 401 });
    });

    const results = await Promise.all([
      lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
        method: "POST",
      }),
      lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
        method: "POST",
      }),
    ]);
    for (const response of results) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { rotation: { status: "failed", code: "invalid_credentials" } },
      });
    }
    expect(await rotationFailureEvents()).toEqual([
      { resource_id: candidateId, status: "failure", failure_code: "invalid_credentials" },
    ]);
    expect(
      await getDb(env).queryOne<{ count: number }>(
        `SELECT count(*) AS count FROM audit_logs
         WHERE action = 'maintenance'
           AND metadata::jsonb ->> 'event' = 'provider_credential_rotation_rejection_not_committed'`
      )
    ).toEqual({ count: 1 });
  });

  it("keeps a rejection intent unresolved when the COMMIT response is lost", async () => {
    const logger = getLogger();
    const warning = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const pending = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-rejection-commit-unknown",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rejected-secret" } },
    });
    const { data } = credentialResponseSchema.parse(await pending.json());
    const candidateId = data.providerCredential.id;
    providerFetch.mockResolvedValue(new Response(null, { status: 401 }));
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw new Error("Lost COMMIT response");
    });

    const response = await lifecycleRequest(
      `/provider-credentials/${candidateId}/complete-rotation`,
      {
        method: "POST",
      }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { rotation: { status: "failed", code: "invalid_credentials" } },
    });
    expect(await rotationFailureEvents()).toEqual([]);
    expect(
      await db.queryOne<{ count: number }>(
        `SELECT count(*) AS count FROM audit_logs intent
       WHERE intent.metadata::jsonb ->> 'auditPhase' = 'intent'
         AND intent.metadata::jsonb -> 'target' ->> 'resourceId' = ?
         AND NOT EXISTS (
           SELECT 1 FROM audit_logs outcome
           WHERE outcome.metadata::jsonb ->> 'auditIntentId' = intent.resource_id
         )`,
        [candidateId]
      )
    ).toEqual({ count: 1 });
    const intent = await db.queryOne<{ resource_id: string }>(
      `SELECT intent.resource_id FROM audit_logs intent
       WHERE intent.metadata::jsonb ->> 'auditPhase' = 'intent'
         AND intent.metadata::jsonb -> 'target' ->> 'resourceId' = ?
         AND NOT EXISTS (
           SELECT 1 FROM audit_logs outcome
           WHERE outcome.metadata::jsonb ->> 'auditIntentId' = intent.resource_id
         )`,
      [candidateId]
    );
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_credential_lifecycle_audit_unresolved",
        provider_credential_id: candidateId,
        audit_intent_id: required(intent).resource_id,
        reason: "commit_outcome_unknown",
      }),
      "sdp_api_credential_lifecycle_audit_unresolved"
    );
  });

  describe.each([
    {
      operation: "rotation",
      command: "complete-rotation",
      event: "provider_credential_rotated",
      action: "rotate",
    },
    {
      operation: "rollback",
      command: "rollback-rotation",
      event: "provider_credential_rolled_back",
      action: "rollback",
    },
    {
      operation: "cancellation",
      command: "deactivate",
      event: "provider_credential_rotation_canceled",
      action: "deactivate",
    },
  ])("$operation COMMIT recovery", ({ operation, command, event, action }) => {
    it.each([false, true])(
      "keeps the ambiguous intent unresolved (transaction committed: %s)",
      async (committed) => {
        const secret = "commit-recovery-secret";
        const providerFetch = vi
          .fn()
          .mockResolvedValueOnce(Response.json({ data: [] }))
          .mockResolvedValue(
            operation === "rollback"
              ? Response.json({ data: [] })
              : new Response(null, { status: 503 })
          );
        vi.stubGlobal("fetch", providerFetch);
        const initial = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
          method: "POST",
          key: "rotate-before-commit-recovery",
          body: { provider: "privy", fields: { appId: APP_ID, appSecret: secret } },
        });
        expect(initial.status).toBe(200);
        const { data } = credentialResponseSchema.parse(await initial.json());
        const candidateId = data.providerCredential.id;
        const targetId = operation === "rollback" ? CREDENTIAL_ID : candidateId;
        const path = `/provider-credentials/${candidateId}/${command}`;
        providerFetch.mockImplementation(async () => Response.json({ data: [] }));

        const logger = getLogger();
        const warning = vi.spyOn(logger, "warn").mockImplementation(() => logger);
        const db = getDb(env);
        const runTransaction = db.transaction.bind(db);
        const lostCommit = new Error(`Lost COMMIT response with sensitive detail: ${secret}`);
        vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
          if (committed) {
            await runTransaction(callback);
          } else {
            // The callback completes, but its writes roll back before another
            // request wins. The loser then observes the winner's committed state.
            await expect(
              runTransaction(async (tx) => {
                await callback(tx);
                throw lostCommit;
              })
            ).rejects.toBe(lostCommit);
            const winner = await lifecycleRequest(path, { method: "POST" });
            expect(winner.status).toBe(200);
          }
          throw lostCommit;
        });

        const response = await lifecycleRequest(path, { method: "POST" });
        expect(response.status).toBe(200);
        expect(
          credentialResponseSchema.parse(await response.json()).data.providerCredential.id
        ).toBe(targetId);
        const outcomes = await db.queryMany<{ id: string }>(
          `SELECT id FROM audit_logs
           WHERE organization_id = ? AND status = 'success'
             AND metadata::jsonb ->> 'event' = ?`,
          [ORGANIZATION_ID, event]
        );
        expect(outcomes).toHaveLength(committed ? 0 : 1);
        const unresolved = await db.queryMany<{ resource_id: string }>(
          `SELECT intent.resource_id FROM audit_logs intent
           WHERE intent.organization_id = ?
             AND intent.metadata::jsonb ->> 'auditPhase' = 'intent'
             AND intent.metadata::jsonb -> 'target' ->> 'resourceId' = ?
             AND intent.metadata::jsonb -> 'target' ->> 'action' = ?
             AND NOT EXISTS (
               SELECT 1 FROM audit_logs outcome
               WHERE outcome.organization_id = intent.organization_id
                 AND outcome.metadata::jsonb ->> 'auditIntentId' = intent.resource_id
             )`,
          [ORGANIZATION_ID, targetId, action]
        );
        expect(unresolved).toHaveLength(1);
        const intent = unresolved[0];
        if (!intent) throw new Error("Expected the unresolved lifecycle intent");
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          {
            event: "sdp_api_credential_lifecycle_audit_unresolved",
            organization_id: ORGANIZATION_ID,
            project_id: PROJECT_A_ID,
            provider: "privy",
            provider_credential_id: targetId,
            audit_intent_id: intent.resource_id,
            request_id: "req_provider_credential_lifecycle",
            operation: action,
            reason: "commit_outcome_unknown",
          },
          "sdp_api_credential_lifecycle_audit_unresolved"
        );
        expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
      }
    );
  });

  it("refuses candidate submission before storage or the candidate check when audit intent is unavailable", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const db = getDb(env);
    await db.execute(
      `ALTER TABLE audit_logs ADD CONSTRAINT sdp_test_fail_rotation_audit
       CHECK (action <> 'maintenance') NOT VALID`
    );
    try {
      await expect(
        lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
          method: "POST",
          key: "rotate-audit-unavailable",
          body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rejected-secret" } },
        })
      ).rejects.toThrow("Required audit record could not be persisted");
      expect(
        await db.queryOne<{ status: string; has_secret: boolean }>(
          `SELECT status, encrypted_secret_payload IS NOT NULL AS has_secret
           FROM provider_credentials WHERE idempotency_key = 'rotate-audit-unavailable'`
        )
      ).toBeNull();
      expect(providerFetch).toHaveBeenCalledOnce();
      expect(await rotationFailureEvents()).toEqual([]);
    } finally {
      await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT sdp_test_fail_rotation_audit");
    }
  });

  it.each(["complete-rotation", "rollback"] as const)(
    "blocks %s before secret access, provider calls or state changes when its audit intent is unavailable",
    async (operation) => {
      const providerFetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValue(
          operation === "rollback"
            ? Response.json({ data: [] })
            : new Response(null, { status: 503 })
        );
      vi.stubGlobal("fetch", providerFetch);
      const created = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: `before-${operation}-audit-outage`,
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });
      const candidateId = credentialResponseSchema.parse(await created.json()).data
        .providerCredential.id;
      const db = getDb(env);
      const before = await db.queryMany("SELECT * FROM provider_credentials ORDER BY id");
      const connectionsBefore = await activeConnectionCredentialIds();
      const secretLookup = vi.spyOn(
        ProviderCredentialStore.prototype,
        "findLifecycleCredentialWithSecret"
      );
      await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT sdp_test_fail_check_audit
        CHECK (action <> 'maintenance') NOT VALID`);
      try {
        await expect(
          lifecycleRequest(
            `/provider-credentials/${candidateId}/${operation === "rollback" ? "rollback-rotation" : operation}`,
            {
              method: "POST",
            }
          )
        ).rejects.toThrow("Required audit record could not be persisted");
        expect(secretLookup).not.toHaveBeenCalled();
        expect(providerFetch).toHaveBeenCalledTimes(2);
        expect(await db.queryMany("SELECT * FROM provider_credentials ORDER BY id")).toEqual(
          before
        );
        expect(await activeConnectionCredentialIds()).toEqual(connectionsBefore);
      } finally {
        await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT sdp_test_fail_check_audit");
      }
    }
  );

  it.each(["submit", "rotate", "rollback"] as const)(
    "preserves confirmed success when the %s audit outcome cannot be saved",
    async (action) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => Response.json({ data: [] }))
      );
      const logger = getLogger();
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => logger);
      const request = {
        method: "POST" as const,
        key: `outcome-outage-${action}`,
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      };
      let currentId = CREDENTIAL_ID;
      if (action === "rollback") {
        const rotated = await lifecycleRequest(
          `/provider-credentials/${currentId}/rotate`,
          request
        );
        currentId = credentialResponseSchema.parse(await rotated.json()).data.providerCredential.id;
      }
      const db = getDb(env);
      await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT sdp_test_fail_outcome_audit
        CHECK (action <> '${action}') NOT VALID`);
      try {
        const response = await lifecycleRequest(
          `/provider-credentials/${currentId}/${action === "rollback" ? "rollback-rotation" : "rotate"}`,
          action === "rollback" ? { method: "POST" } : request
        );
        expect(response.status).toBe(200);
        const resultId = credentialResponseSchema.parse(await response.json()).data
          .providerCredential.id;
        expect(await activeConnectionCredentialIds()).toEqual([
          { provider_credential_id: resultId },
        ]);
        expect(errorLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "audit_critical_outcome_persistence_failed",
            targetAction: action,
          }),
          expect.any(String)
        );
        expect(
          await db.queryOne(`SELECT count(*) AS count FROM audit_logs intent
          WHERE intent.metadata::jsonb ->> 'auditPhase' = 'intent'
            AND NOT EXISTS (SELECT 1 FROM audit_logs outcome
              WHERE outcome.metadata::jsonb ->> 'auditIntentId' = intent.resource_id)`)
        ).toEqual({ count: 1 });
      } finally {
        await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT sdp_test_fail_outcome_audit");
      }
    }
  );

  it("keeps status reads and terminal replays available during audit outage", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const request = {
      method: "POST" as const,
      key: "audit-outage-terminal-replay",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    };
    const response = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      request
    );
    const candidateId = credentialResponseSchema.parse(await response.json()).data
      .providerCredential.id;
    const db = getDb(env);
    const count = await db.queryOne("SELECT count(*) AS count FROM audit_logs");
    await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT sdp_test_fail_replay_audit
      CHECK (action <> 'maintenance') NOT VALID`);
    try {
      expect((await readConnectionCredential()).status).toBe(200);
      expect(
        (await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request)).status
      ).toBe(200);
      expect(
        (
          await lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
            method: "POST",
          })
        ).status
      ).toBe(200);
      expect(await db.queryOne("SELECT count(*) AS count FROM audit_logs")).toEqual(count);
      expect(providerFetch).toHaveBeenCalledTimes(2);
    } finally {
      await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT sdp_test_fail_replay_audit");
    }
  });

  it("logs an unreadable candidate secret without exposing its stored contents", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const pending = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-unreadable-secret",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const { data } = credentialResponseSchema.parse(await pending.json());
    const candidateId = data.providerCredential.id;
    await getDb(env).execute(
      "UPDATE provider_credentials SET encrypted_secret_payload = ? WHERE id = ?",
      ["invalid-secret-ciphertext", candidateId]
    );
    const logger = getLogger();
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const response = await lifecycleRequest(
      `/provider-credentials/${candidateId}/complete-rotation`,
      {
        method: "POST",
      }
    );
    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_credential_lifecycle_failure",
        stage: "secret_read",
        provider_credential_id: candidateId,
        error_name: "CredentialSecretStoreError",
        error_code: "MISSING_SECRET",
      }),
      "sdp_api_credential_lifecycle_failure"
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("invalid-secret-ciphertext");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("new-secret");
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(
      await getDb(env).queryMany(
        `SELECT user_id, request_id, status, metadata::jsonb ->> 'failureCode' AS failure_code
         FROM audit_logs WHERE resource_id = ?
           AND metadata::jsonb ->> 'event' = 'provider_credential_rotation_failed'`,
        [candidateId]
      )
    ).toEqual([
      {
        user_id: USER_ID,
        request_id: "req_provider_credential_lifecycle",
        status: "failure",
        failure_code: "credential_storage_unavailable",
      },
    ]);
  });

  it("persists an uncertain candidate and resumes it without another secret submission", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);

    const first = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-retry-unknown",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    expect(first.status).toBe(200);
    const firstBody = credentialResponseSchema.parse(await first.json());
    expect(firstBody.data).toMatchObject({
      providerCredential: { status: "pending" },
      rotation: { status: "retry_unknown", code: "provider_response_unknown" },
    });

    const completed = await lifecycleRequest(
      `/provider-credentials/${firstBody.data.providerCredential.id}/complete-rotation`,
      { method: "POST" }
    );
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({
      data: {
        providerCredential: { id: firstBody.data.providerCredential.id, status: "active" },
        rotation: { status: "success" },
      },
    });
    expect(providerFetch).toHaveBeenCalledTimes(3);
  });

  it("returns a conflict without a provider call when cancellation wins while completion reads the candidate", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-secret-access-cancel",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    const candidateId = rotatedBody.data.providerCredential.id;
    const held = holdFirstSecretRead(candidateId);

    const completion = lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
      method: "POST",
    });
    await held.started;
    const cancellation = await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
      method: "POST",
    });
    held.release();

    expect(cancellation.status).toBe(200);
    expect((await completion).status).toBe(409);
    expect(providerFetch).toHaveBeenCalledTimes(2);
    const attempt = {
      intent_id: expect.any(String),
      credential_id: candidateId,
      user_id: USER_ID,
      request_id: "req_provider_credential_lifecycle",
      intent_event: "provider_credential_rotation_started",
    };
    expect(await lifecycleAuditAttempts("rotate")).toEqual([
      {
        ...attempt,
        outcome_event: "provider_credential_rotation_retry_unknown",
        outcome_status: "failure",
        failure_code: "provider_response_unknown",
      },
      {
        ...attempt,
        outcome_event: "provider_credential_rotation_failed",
        outcome_status: "failure",
        failure_code: "credential_storage_unavailable",
      },
    ]);
    expect(
      await getDb(env).queryOne("SELECT status FROM provider_credentials WHERE id = ?", [
        candidateId,
      ])
    ).toEqual({ status: "deactivated" });
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
  });

  it("answers a completion with the outcome a same-key retry committed while it read the candidate", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const rotateRequest = {
      method: "POST" as const,
      key: "rotate-retry-during-completion",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    };
    const rotated = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      rotateRequest
    );
    const candidateId = credentialResponseSchema.parse(await rotated.json()).data.providerCredential
      .id;
    const held = holdFirstSecretRead(candidateId);

    const completion = lifecycleRequest(`/provider-credentials/${candidateId}/complete-rotation`, {
      method: "POST",
    });
    await held.started;
    const retry = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      rotateRequest
    );
    held.release();

    const committed = {
      data: {
        providerCredential: { id: candidateId, status: "active" },
        rotation: { status: "success" },
      },
    };
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject(committed);
    const answered = await completion;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject(committed);
    expect(providerFetch).toHaveBeenCalledTimes(3);
    const attempt = {
      intent_id: expect.any(String),
      credential_id: candidateId,
      user_id: USER_ID,
      request_id: "req_provider_credential_lifecycle",
      intent_event: "provider_credential_rotation_started",
    };
    expect(await lifecycleAuditAttempts("rotate")).toEqual([
      {
        ...attempt,
        outcome_event: "provider_credential_rotation_retry_unknown",
        outcome_status: "failure",
        failure_code: "provider_response_unknown",
      },
      {
        ...attempt,
        outcome_event: "provider_credential_rotation_replayed",
        outcome_status: "failure",
        failure_code: null,
      },
      {
        ...attempt,
        outcome_event: "provider_credential_rotated",
        outcome_status: "success",
        failure_code: null,
      },
    ]);
  });

  it("replays a completed rotation by idempotency key without another provider call", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const request = {
      method: "POST" as const,
      key: "rotate-replay",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    };

    const first = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request);
    const firstBody = credentialResponseSchema.parse(await first.json());
    const replay = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, request);

    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      data: {
        providerCredential: { id: firstBody.data.providerCredential.id, status: "active" },
        rotation: { status: "success" },
      },
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects a reused rotation key with a different payload before provider calls", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const path = `/provider-credentials/${CREDENTIAL_ID}/rotate`;
    const first = await lifecycleRequest(path, {
      method: "POST",
      key: "rotate-reused-key",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "first-secret" } },
    });
    expect(first.status).toBe(200);
    const rowsAfterFirst = await getDb(env).queryMany(
      "SELECT * FROM provider_credentials ORDER BY id"
    );

    const reused = await lifecycleRequest(path, {
      method: "POST",
      key: "rotate-reused-key",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "different-secret" } },
    });

    expect(reused.status).toBe(409);
    expect((await reused.json()).error).toEqual({
      code: "CONFLICT",
      message: "Idempotency key already used with different request payload",
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(await getDb(env).queryMany("SELECT * FROM provider_credentials ORDER BY id")).toEqual(
      rowsAfterFirst
    );
  });

  it("replays the exact successful rotation after a later rotation", async () => {
    const providerFetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(Response.json({ data: [] })));
    vi.stubGlobal("fetch", providerFetch);
    const firstRequest = {
      method: "POST" as const,
      key: "rotate-historical-replay",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "first-new-secret" } },
    };
    const first = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      firstRequest
    );
    const firstBody = credentialResponseSchema.parse(await first.json());
    const firstCandidateId = firstBody.data.providerCredential.id;

    const second = await lifecycleRequest(`/provider-credentials/${firstCandidateId}/rotate`, {
      method: "POST",
      key: "rotate-after-historical-replay",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "second-new-secret" } },
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      data: { providerCredential: { status: "active" }, rotation: { status: "success" } },
    });

    const replay = await lifecycleRequest(
      `/provider-credentials/${CREDENTIAL_ID}/rotate`,
      firstRequest
    );

    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      data: {
        providerCredential: { id: firstCandidateId, status: "retired" },
        rotation: { status: "success" },
      },
    });
    expect(providerFetch).toHaveBeenCalledTimes(4);
    expect(
      await getDb(env).queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM provider_credentials"
      )
    ).toEqual({ count: 3 });
  });

  it("rolls every connection back even when the rotation quota is exhausted", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const providerFetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(Response.json({ data: [] })));
    vi.stubGlobal("fetch", providerFetch);
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-rollback",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());

    await seedRateLimit(
      env,
      `metered:credential-rotation:org:${ORGANIZATION_ID}:user:${USER_ID}`,
      5
    );
    await seedRateLimit(env, `metered:credential-rotation:org:${ORGANIZATION_ID}`, 20);

    const rollback = await lifecycleRequest(
      `/provider-credentials/${rotatedBody.data.providerCredential.id}/rollback-rotation`,
      { method: "POST" }
    );

    expect(rollback.status).toBe(200);
    expect(await rollback.json()).toMatchObject({
      data: { providerCredential: { id: CREDENTIAL_ID, status: "active" } },
    });
    expect(
      await getDb(env).queryMany<{ provider_credential_id: string }>(
        "SELECT provider_credential_id FROM custody_connections ORDER BY id"
      )
    ).toEqual([{ provider_credential_id: CREDENTIAL_ID }]);
    const rolledBackFrom = await getDb(env).queryOne<{
      status: string;
      secret_retention_expires_at: string | null;
    }>(`SELECT status, secret_retention_expires_at FROM provider_credentials WHERE id = ?`, [
      rotatedBody.data.providerCredential.id,
    ]);
    expect(rolledBackFrom).toMatchObject({
      status: "retired",
      secret_retention_expires_at: expect.any(String),
    });
    expect(providerFetch).toHaveBeenCalledTimes(3);
  });

  it("allocates beyond failed versions when retrying with a new rotation intent", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", providerFetch);
    const rejected = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "lineage-version-rejected",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rejected-secret" } },
    });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({
      data: { providerCredential: { status: "failed_validation" } },
    });
    providerFetch.mockImplementation(async () => Response.json({ data: [] }));
    expect(
      await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: "lineage-version-after-rejection",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "replacement-secret" } },
      })
    ).toMatchObject({ status: 200 });
    expect(
      await getDb(env).queryMany<{ credential_version: number }>(
        `SELECT credential_version FROM provider_credentials
         WHERE organization_id = ? ORDER BY credential_version`,
        [ORGANIZATION_ID]
      )
    ).toEqual([{ credential_version: 1 }, { credential_version: 2 }, { credential_version: 3 }]);
  });

  it("allocates beyond a rolled-back descendant without reusing its version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => Response.json({ data: [] }))
    );
    const secondResponse = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "lineage-version-two",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "second-secret" } },
    });
    expect(secondResponse.status).toBe(200);
    const second = credentialResponseSchema.parse(await secondResponse.json()).data
      .providerCredential;
    const thirdResponse = await lifecycleRequest(`/provider-credentials/${second.id}/rotate`, {
      method: "POST",
      key: "lineage-version-three",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "third-secret" } },
    });
    expect(thirdResponse.status).toBe(200);
    const third = credentialResponseSchema.parse(await thirdResponse.json()).data
      .providerCredential;
    expect(
      await lifecycleRequest(`/provider-credentials/${third.id}/rollback-rotation`, {
        method: "POST",
      })
    ).toMatchObject({ status: 200 });
    expect(
      await lifecycleRequest(`/provider-credentials/${second.id}/rotate`, {
        method: "POST",
        key: "lineage-version-four",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "fourth-secret" } },
      })
    ).toMatchObject({ status: 200 });
    expect(
      await getDb(env).queryMany<{ credential_version: number }>(
        `SELECT credential_version FROM provider_credentials
         WHERE organization_id = ? ORDER BY credential_version`,
        [ORGANIZATION_ID]
      )
    ).toEqual([
      { credential_version: 1 },
      { credential_version: 2 },
      { credential_version: 3 },
      { credential_version: 4 },
    ]);
  });

  it("returns a conflict when retention cleanup wins before rollback secret access", async () => {
    const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal("fetch", providerFetch);
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-rollback-cleanup",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    const held = holdFirstSecretRead(CREDENTIAL_ID);

    const rollback = lifecycleRequest(
      `/provider-credentials/${rotatedBody.data.providerCredential.id}/rollback-rotation`,
      { method: "POST" }
    );
    await held.started;
    await getDb(env)
      .prepare(
        `UPDATE provider_credentials
         SET encrypted_secret_payload = NULL, secret_retention_expires_at = NULL
         WHERE id = ?`
      )
      .bind(CREDENTIAL_ID)
      .run();
    held.release();

    expect((await rollback).status).toBe(409);
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  describe("when another rollback wins while rollback reads its target", () => {
    async function raceRollbacks(afterWin: () => Promise<void>) {
      const providerFetch = vi.fn().mockImplementation(async () => Response.json({ data: [] }));
      vi.stubGlobal("fetch", providerFetch);
      const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: "rotate-before-rollback-race",
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });
      const currentId = credentialResponseSchema.parse(await rotated.json()).data.providerCredential
        .id;
      const held = holdFirstSecretRead(CREDENTIAL_ID);
      const rollbackPath = `/provider-credentials/${currentId}/rollback-rotation`;

      const losing = lifecycleRequest(rollbackPath, { method: "POST" });
      await held.started;
      const winning = await lifecycleRequest(rollbackPath, { method: "POST" });
      await afterWin();
      held.release();
      return { providerFetch, winning, losing: await losing };
    }

    const attempt = {
      intent_id: expect.any(String),
      credential_id: CREDENTIAL_ID,
      user_id: USER_ID,
      request_id: "req_provider_credential_lifecycle",
      intent_event: "provider_credential_rollback_started",
    };
    const rolledBack = {
      ...attempt,
      outcome_event: "provider_credential_rolled_back",
      outcome_status: "success",
      failure_code: null,
    };

    it("answers with the committed rollback without a provider call", async () => {
      const { providerFetch, winning, losing } = await raceRollbacks(async () => {});

      expect(winning.status).toBe(200);
      const won = credentialResponseSchema.parse(await winning.json()).data;
      expect(won.providerCredential).toMatchObject({ id: CREDENTIAL_ID, status: "active" });
      expect(losing.status).toBe(200);
      expect(credentialResponseSchema.parse(await losing.json()).data).toEqual(won);
      expect(providerFetch).toHaveBeenCalledTimes(3);
      expect(await lifecycleAuditAttempts("rollback")).toEqual([
        {
          ...attempt,
          outcome_event: "provider_credential_rollback_replayed",
          outcome_status: "failure",
          failure_code: null,
        },
        rolledBack,
      ]);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: CREDENTIAL_ID },
      ]);
    });

    it("returns a conflict without a provider call when the target's Connections changed since", async () => {
      const { providerFetch, winning, losing } = await raceRollbacks(async () => {
        await getDb(env).execute(
          "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
          [CONNECTION_A_ID]
        );
      });

      expect(winning.status).toBe(200);
      expect(losing.status).toBe(409);
      expect(providerFetch).toHaveBeenCalledTimes(3);
      expect(await lifecycleAuditAttempts("rollback")).toEqual([
        {
          ...attempt,
          outcome_event: "provider_credential_rollback_failed",
          outcome_status: "failure",
          failure_code: "rollback_target_changed",
        },
        rolledBack,
      ]);
    });
  });

  it("cancels an unreferenced pending candidate without a fallible post-commit read", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValue(new Response(null, { status: 503 }))
    );
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-cancel",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    const candidateId = rotatedBody.data.providerCredential.id;
    await seedRateLimit(
      env,
      `metered:credential-rotation:org:${ORGANIZATION_ID}:user:${USER_ID}`,
      5
    );
    await seedRateLimit(env, `metered:credential-rotation:org:${ORGANIZATION_ID}`, 20);
    const findLifecycleCredential = ProviderCredentialStore.prototype.findLifecycleCredential;
    vi.spyOn(ProviderCredentialStore.prototype, "findLifecycleCredential").mockImplementation(
      async function (this: ProviderCredentialStore, organizationId, credentialId, options) {
        const credential = await findLifecycleCredential.call(
          this,
          organizationId,
          credentialId,
          options
        );
        if (credential?.id === candidateId && credential.status === "deactivated") {
          throw new Error("post-commit reads are unavailable");
        }
        return credential;
      }
    );

    const canceled = await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
      method: "POST",
    });

    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({
      data: {
        providerCredential: { id: candidateId, status: "deactivated" },
      },
    });
    expect(
      await getDb(env).queryMany<{ provider_credential_id: string }>(
        "SELECT provider_credential_id FROM custody_connections ORDER BY id"
      )
    ).toEqual([{ provider_credential_id: CREDENTIAL_ID }]);
    expect(
      await getDb(env).queryOne<{ encrypted_secret_payload: string | null }>(
        "SELECT encrypted_secret_payload FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({ encrypted_secret_payload: null });
  });

  it("keeps a committed GCP candidate cancellation successful when cleanup cannot start", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValue(new Response(null, { status: 503 }))
    );
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-gcp-cancel",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    await getDb(env)
      .prepare(
        `UPDATE provider_credentials
         SET storage_backend = 'gcp_secret_manager', encrypted_secret_payload = NULL,
             secret_ref = 'projects/123/secrets/sdp-provider-credentials-test',
             secret_version_ref = 'projects/123/secrets/sdp-provider-credentials-test/versions/1'
         WHERE id = ?`
      )
      .bind(rotatedBody.data.providerCredential.id)
      .run();
    env.GCP_SECRET_MANAGER_PROJECT_ID = undefined;

    const canceled = await lifecycleRequest(
      `/provider-credentials/${rotatedBody.data.providerCredential.id}/deactivate`,
      { method: "POST" }
    );

    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({
      data: { providerCredential: { status: "deactivated" } },
    });
    expect(
      await getDb(env).queryOne<{ secret_retention_expires_at: string | null }>(
        "SELECT secret_retention_expires_at FROM provider_credentials WHERE id = ?",
        [rotatedBody.data.providerCredential.id]
      )
    ).toEqual({ secret_retention_expires_at: expect.any(String) });
  });

  it("blocks cancellation when an invariant-breach reference owns an active wallet", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValue(new Response(null, { status: 503 }))
    );
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-invariant-breach",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    const candidateId = rotatedBody.data.providerCredential.id;
    const db = getDb(env);
    await insertTestCustodyConnection(db, {
      id: "cconn_candidate_invariant",
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_A_ID,
      provider: "privy",
      credential: { id: candidateId, projectId: PROJECT_A_ID },
      fireblocksVaultAccountId: null,
      status: "deactivated",
      setupMetadata: {},
      providerAccountFingerprint: null,
      lastCheckStatus: null,
      lastCheckAt: null,
      lastCheckFailureCode: null,
      activatedAt: null,
      deactivatedAt: new Date().toISOString(),
      createdBy: USER_ID,
      createdAt: new Date().toISOString(),
    });
    await seedByokCustodyWallet(db, {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_A_ID,
      provider: "privy",
      custodyConnectionId: "cconn_candidate_invariant",
      id: "cwlt_candidate_invariant",
      walletId: "provider-candidate-invariant",
      publicKey: "address-candidate-invariant",
    });

    const canceled = await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
      method: "POST",
    });

    expect(canceled.status).toBe(409);
    expect((await canceled.json()).error).toEqual({
      code: "CONFLICT",
      message: "Credential cannot be deactivated while it is in use",
    });
    expect(
      await db.queryMany(
        `SELECT resource_id, metadata::jsonb ->> 'reasonCode' AS reason_code
         FROM audit_logs WHERE action = 'blocked_deactivation'`
      )
    ).toEqual([{ resource_id: candidateId, reason_code: "active_wallets" }]);
    expect(
      await db.queryOne<{ status: string }>(
        "SELECT status FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({ status: "pending" });
  });

  it("returns 503 when a retryable Provider outcome cannot be persisted", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValue(new Response(null, { status: 503 }))
    );
    vi.spyOn(ProviderCredentialStore.prototype, "recordRotationRetryUnknown").mockRejectedValueOnce(
      new Error("database unavailable")
    );

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-unpersisted-outcome",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });

    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("new-secret");
    expect(await activeConnectionCredentialIds()).toEqual([
      { provider_credential_id: CREDENTIAL_ID },
    ]);
  });

  it("validates credentials at the 4096-character input limit", async () => {
    const appId = "a".repeat(4096);
    const appSecret = ` ${"s".repeat(4094)} `;
    const providerFetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-max-length-fields",
      body: { provider: "privy", fields: { appId: ` ${appId} `, appSecret } },
    });

    expect(response.status).toBe(400);
    expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString("base64")}`,
          "privy-app-id": appId,
        }),
      })
    );
  });

  it.each(["appId", "appSecret"])("rejects oversized %s before secret-store I/O", async (field) => {
    env.CREDENTIAL_SECRET_STORE_BACKEND = "gcp_secret_manager";
    env.GCP_SECRET_MANAGER_PROJECT_ID = "sdp-lifecycle-test";
    env.GCP_SECRET_MANAGER_SECRET_PREFIX = "sdp-provider-credentials";
    const providerFetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-oversized-field",
      body: {
        provider: "privy",
        fields: { appId: APP_ID, appSecret: "new-secret", [field]: "x".repeat(4097) },
      },
    });

    expect(response.status).toBe(400);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("rejects malformed rotation input before writing a candidate", async () => {
    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-unknown-field",
      body: {
        provider: "privy",
        fields: { appId: APP_ID, appSecret: "new-secret" },
        connectionIds: [CONNECTION_A_ID],
      },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "BAD_REQUEST", message: "Invalid request body" },
    });
    expect(
      await getDb(env).queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM provider_credentials"
      )
    ).toEqual({ count: 1 });
  });

  it("rejects an orphan rotation target before Provider I/O", async () => {
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'deactivated', deactivated_at = sdp_iso_now()
         WHERE provider_credential_id = ?`
      )
      .bind(CREDENTIAL_ID)
      .run();
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);

    const response = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-orphan",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({
      code: "CONFLICT",
      message: "Credential rotation is not available",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("blocks rollback while a retryable direct child is pending", async () => {
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", providerFetch);
    const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
      method: "POST",
      key: "rotate-before-pending-child",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
    });
    expect(rotated.status).toBe(200);
    const rotatedBody = credentialResponseSchema.parse(await rotated.json());
    expect(rotatedBody.data).toMatchObject({
      providerCredential: { status: "active" },
      rotation: { status: "success" },
    });
    const currentId = rotatedBody.data.providerCredential.id;

    const pending = await lifecycleRequest(`/provider-credentials/${currentId}/rotate`, {
      method: "POST",
      key: "rotate-pending-before-rollback",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "pending-secret" } },
    });
    expect(pending.status).toBe(200);
    const pendingBody = credentialResponseSchema.parse(await pending.json());
    expect(pendingBody.data).toMatchObject({
      providerCredential: { status: "pending" },
      rotation: { status: "retry_unknown", code: "provider_response_unknown" },
    });
    const candidateId = pendingBody.data.providerCredential.id;

    const response = await lifecycleRequest(
      `/provider-credentials/${currentId}/rollback-rotation`,
      {
        method: "POST",
      }
    );

    expect(response.status).toBe(409);
    expect(providerFetch).toHaveBeenCalledTimes(4);
    const state = await readConnectionCredential();
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({
      data: {
        providerCredential: { id: currentId, status: "active" },
        rotationCandidate: { id: candidateId, status: "pending" },
        rollback: {
          providerCredential: { id: CREDENTIAL_ID, status: "retired" },
          expiresAt: expect.any(String),
        },
      },
    });
    expect(
      await getDb(env).queryMany<{ provider_credential_id: string }>(
        "SELECT provider_credential_id FROM custody_connections ORDER BY id"
      )
    ).toEqual([{ provider_credential_id: currentId }]);

    const canceled = await lifecycleRequest(`/provider-credentials/${candidateId}/deactivate`, {
      method: "POST",
    });
    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({
      data: { providerCredential: { id: candidateId, status: "deactivated" } },
    });
    expect(
      await getDb(env).queryOne<{ status: string; encrypted_secret_payload: string | null }>(
        "SELECT status, encrypted_secret_payload FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({ status: "deactivated", encrypted_secret_payload: null });
    const afterCancellation = await readConnectionCredential();
    expect(afterCancellation.status).toBe(200);
    expect(await afterCancellation.json()).toMatchObject({
      data: {
        providerCredential: { id: currentId, status: "active" },
        rotationCandidate: null,
      },
    });
    expect(providerFetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    { failureCode: "credential_storage_unavailable", providerStatus: 200, httpStatus: 500 },
    { failureCode: "invalid_credentials", providerStatus: 401, httpStatus: 409 },
    { failureCode: "provider_account_mismatch", providerStatus: 200, httpStatus: 409 },
    { failureCode: "provider_response_unknown", providerStatus: 503, httpStatus: 503 },
  ])(
    "audits rollback $failureCode without changing the active version",
    async ({ failureCode, providerStatus, httpStatus }) => {
      const providerFetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValueOnce(Response.json({ data: [] }, { status: providerStatus }));
      vi.stubGlobal("fetch", providerFetch);
      const rotated = await lifecycleRequest(`/provider-credentials/${CREDENTIAL_ID}/rotate`, {
        method: "POST",
        key: `rotate-before-rollback-${failureCode}`,
        body: { provider: "privy", fields: { appId: APP_ID, appSecret: "new-secret" } },
      });
      expect(rotated.status).toBe(200);
      const currentId = credentialResponseSchema.parse(await rotated.json()).data.providerCredential
        .id;
      const db = getDb(env);
      if (failureCode === "credential_storage_unavailable") {
        await db.execute(
          "UPDATE provider_credentials SET encrypted_secret_payload = ? WHERE id = ?",
          ["unreadable-rollback-secret", CREDENTIAL_ID]
        );
      } else if (failureCode === "provider_account_mismatch") {
        await db.execute(
          "UPDATE custody_connections SET provider_account_fingerprint = ? WHERE provider_credential_id = ?",
          [await getPrivyProviderAccountFingerprint("other-privy-account"), currentId]
        );
      }
      const before = await db.queryMany("SELECT * FROM provider_credentials ORDER BY id");

      const response = await lifecycleRequest(
        `/provider-credentials/${currentId}/rollback-rotation`,
        {
          method: "POST",
        }
      );

      expect(response.status).toBe(httpStatus);
      expect(await lifecycleAuditAttempts("rollback")).toEqual([
        {
          intent_id: expect.any(String),
          credential_id: CREDENTIAL_ID,
          user_id: USER_ID,
          request_id: "req_provider_credential_lifecycle",
          intent_event: "provider_credential_rollback_started",
          outcome_event: "provider_credential_rollback_failed",
          outcome_status: "failure",
          failure_code: failureCode,
        },
      ]);
      expect(await db.queryMany("SELECT * FROM provider_credentials ORDER BY id")).toEqual(before);
      expect(await activeConnectionCredentialIds()).toEqual([
        { provider_credential_id: currentId },
      ]);
      expect(providerFetch).toHaveBeenCalledTimes(
        failureCode === "credential_storage_unavailable" ? 2 : 3
      );
    }
  );
});
