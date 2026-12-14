import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { credentialFingerprint } from "@/services/custody/byok-credential";
import { ProviderCredentialStore } from "@/services/stores/provider-credential.store";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import {
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  seedTestPrivyConnection,
  type TestStoredProviderCredential,
  testSecretManagerCredential,
} from "@/test/helpers/custody-connections";
import { stubCustodyProvider } from "@/test/helpers/custody-provider";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import { fromProvider, safeProxyRequest } from "@/test/helpers/safe-proxy";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

const ORGANIZATION_ID = "org_byok_release_channel";
const PROJECT_ID = "prj_byok_release_channel";
const USER_ID = "usr_byok_release_channel";
const CREDENTIAL_ID = "pcred_byok_release_channel";
const SUCCESSOR_CREDENTIAL_ID = "pcred_byok_release_channel_successor";
const CONNECTION_ID = "cconn_byok_release_channel";
const CUSTODY_WALLET_ID = "cwlt_byok_release_channel_installed";
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const APP_ID = "privy-app-1234";
const APP_SECRET = "exact secret";
const appFingerprint = () =>
  credentialFingerprint({ provider: "privy", fields: { appId: APP_ID, appSecret: APP_SECRET } });
const CHANNEL_REFUSAL = {
  code: "FORBIDDEN",
  message: "The privy custody provider is not available in this release channel for byok custody.",
  details: { reason: "custody_provider_not_in_release_channel" },
};
const VALID_BODY = {
  provider: "privy",
  fields: {
    credentialLabel: "Treasury Privy",
    scope: "project",
    appId: APP_ID,
    appSecret: APP_SECRET,
  },
} as const;

let clerkToken: string;

async function storedCredential(
  status: TestStoredProviderCredential["status"],
  stored: TestStoredProviderCredential["stored"]
): Promise<TestStoredProviderCredential> {
  return {
    id: CREDENTIAL_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    label: "Treasury Privy",
    stored,
    credentialFingerprint: await appFingerprint(),
    displayMetadata: { appIdSuffix: "1234" },
    status,
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
  };
}

async function seedPendingInstallation(providerAccountFingerprint: string | null): Promise<void> {
  const db = getDb(env);
  const credential = await storedCredential("pending", testSecretManagerCredential(CREDENTIAL_ID));
  await insertTestStoredProviderCredential(db, credential);
  await insertTestCustodyConnection(db, {
    id: CONNECTION_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    credential,
    fireblocksVaultAccountId: null,
    status: "pending",
    setupMetadata: {},
    providerAccountFingerprint,
    lastCheckStatus: null,
    lastCheckAt: null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: SEEDED_AT,
  });
}

async function seedActiveConnection(): Promise<void> {
  const providerAccountFingerprint = await appFingerprint();
  await getDb(env).transaction(async (tx) => {
    await seedTestPrivyConnection(tx, {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      connectionId: CONNECTION_ID,
      credentialId: CREDENTIAL_ID,
      createdBy: USER_ID,
      stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "byok-channel-ciphertext" },
      providerAccountFingerprint,
      lastCheckStatus: "success",
      wallets: [
        {
          id: CUSTODY_WALLET_ID,
          walletId: "privy_byok_release_channel_installed",
          publicKey: syntheticAddress(1),
          label: null,
          purpose: null,
          status: "active",
        },
      ],
      defaultCustodyWalletId: CUSTODY_WALLET_ID,
    });
  });
}

async function seedTornDownConnection(): Promise<void> {
  const db = getDb(env);
  const credential = await storedCredential("active", {
    storageBackend: "encrypted_db",
    encryptedSecretPayload: "byok-channel-ciphertext",
  });
  await insertTestStoredProviderCredential(db, credential);
  await insertTestCustodyConnection(db, {
    id: CONNECTION_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    credential,
    fireblocksVaultAccountId: null,
    status: "deactivated",
    setupMetadata: {},
    providerAccountFingerprint: await appFingerprint(),
    lastCheckStatus: "success",
    lastCheckAt: SEEDED_AT,
    lastCheckFailureCode: null,
    activatedAt: SEEDED_AT,
    deactivatedAt: SEEDED_AT,
    createdBy: USER_ID,
    createdAt: SEEDED_AT,
  });
}

async function seedSuccessor(
  lifecycle: Pick<TestStoredProviderCredential, "status" | "deactivatedAt">
): Promise<void> {
  await insertTestStoredProviderCredential(getDb(env), {
    id: SUCCESSOR_CREDENTIAL_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    label: "Privy",
    stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "byok-channel-successor" },
    credentialFingerprint: await appFingerprint(),
    displayMetadata: {},
    status: lifecycle.status,
    credentialVersion: 2,
    rotatedFromProviderCredentialId: CREDENTIAL_ID,
    lastValidatedAt: null,
    deactivatedAt: lifecycle.deactivatedAt,
    createdBy: USER_ID,
  });
}

async function seedFailedCandidate(): Promise<void> {
  await seedSuccessor({ status: "pending", deactivatedAt: null });
  expect(
    await new ProviderCredentialStore(getDb(env)).recordRotationFailure(
      SUCCESSOR_CREDENTIAL_ID,
      "invalid_credentials"
    )
  ).toBe(true);
}

function dashboardRequest(
  path: string,
  options: { method: "GET" | "POST"; idempotencyKey: string | null; body: unknown }
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${clerkToken}`,
    "Content-Type": "application/json",
    "X-Project-ID": PROJECT_ID,
  };
  if (options.idempotencyKey !== null) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  return Promise.resolve(
    app.request(
      path,
      {
        method: options.method,
        headers,
        ...(options.body === null ? {} : { body: JSON.stringify(options.body) }),
      },
      env
    )
  );
}

function submit(idempotencyKey: string): Promise<Response> {
  return dashboardRequest("/internal/dashboard/custody/provider-credentials", {
    method: "POST",
    idempotencyKey,
    body: VALID_BODY,
  });
}

async function domainCounts(): Promise<{
  credentials: number;
  connections: number;
  wallets: number;
}> {
  const counts = await getDb(env).queryOne<{
    credentials: number;
    connections: number;
    wallets: number;
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM provider_credentials) AS credentials,
       (SELECT COUNT(*)::int FROM custody_connections) AS connections,
       (SELECT COUNT(*)::int FROM custody_wallets) AS wallets`
  );
  return required(counts);
}

async function credentialState() {
  return getDb(env).queryMany("SELECT * FROM provider_credentials ORDER BY id");
}

async function connectionState() {
  return getDb(env).queryOne(
    `SELECT status, last_check_status, last_check_at, provider_account_fingerprint
     FROM custody_connections WHERE id = ?`,
    [CONNECTION_ID]
  );
}

describe("BYOK Privy outside the release channel", () => {
  const original = {
    gcpProjectId: env.GCP_SECRET_MANAGER_PROJECT_ID,
    fingerprintPepper: env.CREDENTIAL_FINGERPRINT_PEPPER,
  };
  const providerFetch = vi.fn<typeof fetch>();

  beforeEach(async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    await seedTestDatabase(env);
    await clearKVStores(env);
    env.GCP_SECRET_MANAGER_PROJECT_ID = "sdp-byok-channel";
    env.CREDENTIAL_FINGERPRINT_PEPPER = "byok-release-channel-fingerprint-pepper";
    clerkToken = await seedCustodyAdmin(env, {
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      tier: "individual",
    });
    providerFetch.mockReset();
    vi.stubGlobal("fetch", providerFetch);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    env.GCP_SECRET_MANAGER_PROJECT_ID = original.gcpProjectId;
    env.CREDENTIAL_FINGERPRINT_PEPPER = original.fingerprintPepper;
    await clearKVStores(env);
  });

  it("refuses a first submission before any secret or domain write", async () => {
    const response = await submit("byok-out-first-submission");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: CHANNEL_REFUSAL,
      meta: { requestId: expect.any(String) },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await domainCounts()).toEqual({ credentials: 0, connections: 0, wallets: 0 });
  });

  it("replays an identical earlier submission and refuses a new key", async () => {
    custodyReleaseChannel.outOfChannelMode = null;
    const safeProxy = stubSafeProxyCredentials();
    const checks = stubCustodyProvider(() => ({ status: 200, body: { data: [] } }));
    const first = await submit("byok-out-replay");
    expect(first.status).toBe(201);
    const firstData = z.object({ data: z.unknown() }).parse(await first.json()).data;
    custodyReleaseChannel.outOfChannelMode = "byok";

    const replay = await submit("byok-out-replay");
    const fresh = await submit("byok-out-new-key");

    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual({
      data: firstData,
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    expect(fresh.status).toBe(403);
    expect(await fresh.json()).toEqual({
      error: CHANNEL_REFUSAL,
      meta: { requestId: expect.any(String) },
    });
    expect(checks).toHaveLength(1);
    expect(safeProxy.writes).toHaveLength(1);
    expect(await domainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });
  });

  it("refuses completing a pre-fingerprint installation without secret or Provider access", async () => {
    await seedPendingInstallation(null);
    const before = await connectionState();

    const response = await dashboardRequest(
      `/internal/dashboard/custody/connections/${CONNECTION_ID}/complete-installation`,
      { method: "POST", idempotencyKey: null, body: null }
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: CHANNEL_REFUSAL,
      meta: { requestId: expect.any(String) },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await connectionState()).toEqual(before);
  });

  it("reconciles a pinned installation by Provider GET only", async () => {
    await seedPendingInstallation(await appFingerprint());
    providerFetch.mockResolvedValueOnce(
      fromProvider({
        id: "wallet-byok-release-channel",
        address: syntheticAddress(2),
        chain_type: "solana",
        external_id: `sdp_${CONNECTION_ID}`,
      })
    );

    const response = await dashboardRequest(
      `/internal/dashboard/custody/connections/${CONNECTION_ID}/complete-installation`,
      { method: "POST", idempotencyKey: null, body: null }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        providerCredential: {
          id: CREDENTIAL_ID,
          provider: "privy",
          label: "Treasury Privy",
          scope: "project",
          projectId: PROJECT_ID,
          status: "active",
          createdAt: expect.any(String),
          displayMetadata: { appIdSuffix: "1234" },
        },
        connectionId: CONNECTION_ID,
        completion: { status: "success", attemptedAt: expect.any(String) },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    expect(providerFetch).toHaveBeenCalledOnce();
    const sent = new Request(...required(providerFetch.mock.calls[0]));
    expect(sent.method).toBe("GET");
    expect(safeProxyRequest(sent)).toEqual({
      provider: "privy",
      cluster: "devnet",
      path: `/v1/wallets/ext_wal_sdp_${CONNECTION_ID}`,
      credentialRef: testSecretManagerCredential(CREDENTIAL_ID).secretVersionRef,
    });
  });

  it.each([
    {
      operation: "rollback",
      state: "a retired Credential",
      seed: () => seedSuccessor({ status: "retired", deactivatedAt: null }),
      path: `/internal/dashboard/custody/provider-credentials/${SUCCESSOR_CREDENTIAL_ID}/rollback-rotation`,
      idempotencyKey: null,
      body: null,
    },
    {
      operation: "rotate",
      state: "a deactivated Credential",
      seed: () => seedSuccessor({ status: "deactivated", deactivatedAt: SEEDED_AT }),
      path: `/internal/dashboard/custody/provider-credentials/${SUCCESSOR_CREDENTIAL_ID}/rotate`,
      idempotencyKey: "byok-out-rotate-deactivated",
      body: { provider: "privy", fields: { appId: APP_ID, appSecret: "rotated secret" } },
    },
    {
      operation: "complete-rotation",
      state: "a failed rotation candidate",
      seed: seedFailedCandidate,
      path: `/internal/dashboard/custody/provider-credentials/${SUCCESSOR_CREDENTIAL_ID}/complete-rotation`,
      idempotencyKey: null,
      body: null,
    },
  ])(
    "refuses $operation on $state before its state check",
    async ({ seed, path, idempotencyKey, body }) => {
      await seedActiveConnection();
      await seed();
      const before = await credentialState();

      const response = await dashboardRequest(path, { method: "POST", idempotencyKey, body });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: CHANNEL_REFUSAL,
        meta: { requestId: expect.any(String) },
      });
      expect(providerFetch).not.toHaveBeenCalled();
      expect(await credentialState()).toEqual(before);
    }
  );

  it("deactivates a Credential whose Connection is torn down", async () => {
    await seedTornDownConnection();
    const [before] = await credentialState();

    const response = await dashboardRequest(
      `/internal/dashboard/custody/provider-credentials/${CREDENTIAL_ID}/deactivate`,
      { method: "POST", idempotencyKey: null, body: null }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        providerCredential: {
          id: CREDENTIAL_ID,
          provider: "privy",
          label: "Treasury Privy",
          scope: "project",
          projectId: PROJECT_ID,
          status: "deactivated",
          createdAt: expect.any(String),
          displayMetadata: { appIdSuffix: "1234" },
        },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    const after = await credentialState();
    const times = z
      .object({
        deactivated_at: z.iso.datetime({ precision: 3 }),
        updated_at: z.iso.datetime({ precision: 3 }),
      })
      .parse(after[0]);
    expect(after).toEqual([
      {
        ...required(before),
        status: "deactivated",
        encrypted_secret_payload: null,
        ...times,
        deactivated_at_ts: new Date(times.deactivated_at),
        updated_at_ts: new Date(times.updated_at),
      },
    ]);
  });

  it("lists an active Connection as not runtime-executable", async () => {
    await seedActiveConnection();

    const response = await dashboardRequest("/internal/dashboard/custody/connections", {
      method: "GET",
      idempotencyKey: null,
      body: null,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        connections: [
          {
            id: CONNECTION_ID,
            provider: "privy",
            label: "Privy",
            status: "active",
            isRuntimeExecutionAllowed: false,
            createdAt: expect.any(String),
            activatedAt: expect.any(String),
            lastCheck: { status: "success", at: expect.any(String), failureCode: null },
            pendingWalletLabel: null,
          },
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
  });
});
