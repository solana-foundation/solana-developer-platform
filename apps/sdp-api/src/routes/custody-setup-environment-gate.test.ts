import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { CustodyProvider, CustodySetupRefusalReason } from "@sdp/types/custody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { custodyWalletResponse } from "@/openapi/paths/responses";
import { getLogger } from "@/runtime/logger";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";
import * as custodyProvisioning from "@/services/custody/provisioning";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedProjectApiKey, type TestApiKeyMaterial } from "@/test/helpers/api-keys";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { env } from "@/test/helpers/env";
import { generateTestLocalCustodyKey } from "@/test/helpers/local-custody-key";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

const provisionPrivyWalletMock = vi.spyOn(custodyProvisioning, "provisionPrivyWallet");
const provisionFireblocksVaultMock = vi.spyOn(
  custodyProvisioning,
  "provisionFireblocksVaultAccount"
);

const ORGANIZATION_ID = "org_custody_setup_gate";
const USER_ID = "usr_custody_setup_gate";
const PROJECT_IDS = {
  sandbox: "prj_custody_setup_gate",
  production: "prj_custody_setup_gate_production",
} as const satisfies Record<SdpEnvironment, string>;
const API_KEYS = {
  sandbox: {
    id: "key_custody_setup_gate_sandbox",
    raw: "sk_test_custody_setup_gate",
    prefix: "sk_test_csg",
  },
  production: {
    id: "key_custody_setup_gate_production",
    raw: "sk_live_custody_setup_gate",
    prefix: "sk_live_csg",
  },
} as const satisfies Record<SdpEnvironment, TestApiKeyMaterial>;
const APP_ID = "privy-app-setup-gate";
const PRIVY_WALLET_ID = "wallet-custody-setup-gate";
const PRIVY_WALLET_ADDRESS = TEST_SOLANA_ADDRESSES.wallet1;
const SUBMISSION_BODY = {
  provider: "privy",
  fields: {
    credentialLabel: "Treasury Privy",
    scope: "project",
    appId: APP_ID,
    appSecret: "setup gate secret",
  },
} as const;
const OUT_OF_CHANNEL_REFUSAL = {
  error: {
    code: "FORBIDDEN",
    message:
      "The privy custody provider is not available in this release channel for byok custody.",
    details: { reason: "custody_provider_not_in_release_channel" },
  },
  meta: { requestId: expect.any(String) },
};

let clerkToken: string;

function cachedApiKey(environment: SdpEnvironment): SeededApiKey {
  return {
    id: API_KEYS[environment].id,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS[environment],
    grants: ALL_API_KEY_GRANTS,
    environment,
    rateLimitTier: "standard",
    allowedIps: null,
    status: "active",
    expiresAt: null,
  };
}

async function seedFixture(): Promise<void> {
  clerkToken = await seedCustodyAdmin(env, {
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    projectId: PROJECT_IDS.sandbox,
    tier: "individual",
  });
  await seedEnvironmentApiKey("sandbox");
  await seedEnvironmentApiKey("production");
}

async function seedEnvironmentApiKey(environment: SdpEnvironment): Promise<void> {
  const keyHash = await seedProjectApiKey(getDb(env), env, {
    key: API_KEYS[environment],
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS[environment],
    createdBy: USER_ID,
    grants: ALL_API_KEY_GRANTS,
  });
  await seedApiKeyRow(env, keyHash, cachedApiKey(environment));
}

function createManagedWallet(
  environment: SdpEnvironment,
  provider: CustodyProvider,
  idempotencyKey: string
): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/v1/wallets",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEYS[environment].raw}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ provider }),
      },
      env
    )
  );
}

function submit(environment: SdpEnvironment, idempotencyKey: string): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/internal/dashboard/custody/provider-credentials",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${clerkToken}`,
          "Content-Type": "application/json",
          "X-Project-ID": PROJECT_IDS[environment],
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(SUBMISSION_BODY),
      },
      env
    )
  );
}

function getConnection(environment: SdpEnvironment, connectionId: string): Promise<Response> {
  return Promise.resolve(
    app.request(
      `/internal/dashboard/custody/connections/${connectionId}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${clerkToken}`,
          "X-Project-ID": PROJECT_IDS[environment],
        },
      },
      env
    )
  );
}

function complete(environment: SdpEnvironment, connectionId: string): Promise<Response> {
  return Promise.resolve(
    app.request(
      `/internal/dashboard/custody/connections/${connectionId}/complete-installation`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${clerkToken}`,
          "X-Project-ID": PROJECT_IDS[environment],
        },
      },
      env
    )
  );
}

async function submittedConnectionId(response: Response): Promise<string> {
  expect(response.status).toBe(201);
  return z.object({ data: z.object({ connectionId: z.string() }) }).parse(await response.json())
    .data.connectionId;
}

function stubSuccessfulPrivyInstallation(connectionId: string): void {
  vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ data: [], next_cursor: null }))
    .mockResolvedValueOnce(Response.json({ error: "wallet not found" }, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({
        id: PRIVY_WALLET_ID,
        address: PRIVY_WALLET_ADDRESS,
        chain_type: "solana",
        external_id: `sdp_${connectionId}`,
      })
    );
}

function completionBody(environment: SdpEnvironment, connectionId: string) {
  return {
    data: {
      providerCredential: {
        id: expect.stringMatching(/^pcred_/),
        provider: "privy",
        label: "Treasury Privy",
        scope: "project",
        projectId: PROJECT_IDS[environment],
        status: "active",
        createdAt: expect.any(String),
        displayMetadata: { appIdSuffix: "gate" },
      },
      connectionId,
      completion: { status: "success", attemptedAt: expect.any(String) },
    },
    meta: { requestId: expect.any(String), timestamp: expect.any(String) },
  };
}

async function custodyRows() {
  const db = getDb(env);
  return {
    wallets: await db.queryMany("SELECT * FROM custody_wallets ORDER BY id"),
    credentials: await db.queryMany("SELECT * FROM provider_credentials ORDER BY id"),
    connections: await db.queryMany("SELECT * FROM custody_connections ORDER BY id"),
  };
}

async function auditRows() {
  return getDb(env).queryMany("SELECT * FROM audit_logs WHERE organization_id = ? ORDER BY id", [
    ORGANIZATION_ID,
  ]);
}

const NO_CUSTODY_ROWS = { wallets: [], credentials: [], connections: [] };
const MANAGED_REFUSAL_EVENT = "sdp_api_custody_use_refused";
const REFUSAL_EVENT = "sdp_api_project_provider_refused";

function spyOnWarn() {
  const logger = getLogger();
  return vi.spyOn(logger, "warn").mockImplementation(() => logger);
}

function refusalLogs(warn: ReturnType<typeof spyOnWarn>) {
  return warn.mock.calls.filter((call) => call[1] === REFUSAL_EVENT);
}

function refusalLog(
  environment: SdpEnvironment,
  provider: CustodyProvider,
  mode: "managed" | "byok",
  reason: CustodySetupRefusalReason
) {
  return [
    {
      event: REFUSAL_EVENT,
      organization_id: ORGANIZATION_ID,
      project_id: PROJECT_IDS[environment],
      environment,
      family: "custody",
      provider,
      mode,
      reason,
    },
    REFUSAL_EVENT,
  ];
}

describe("Custody setup by project environment", () => {
  const original = {
    privyAppId: env.PRIVY_APP_ID,
    privyAppSecret: env.PRIVY_APP_SECRET,
    fireblocksApiKey: env.FIREBLOCKS_API_KEY,
    fireblocksApiSecret: env.FIREBLOCKS_API_SECRET,
    backend: env.CREDENTIAL_SECRET_STORE_BACKEND,
    encryptionKey: env.CUSTODY_ENCRYPTION_KEY,
    fingerprintPepper: env.CREDENTIAL_FINGERPRINT_PEPPER,
    deploymentMode: env.SDP_DEPLOYMENT_MODE,
    custodyPrivateKey: env.CUSTODY_PRIVATE_KEY,
  };

  beforeEach(async () => {
    custodyReleaseChannel.outOfChannelMode = null;
    custodyReleaseChannel.stageOverride = null;
    vi.clearAllMocks();
    env.PRIVY_APP_ID = "managed-privy-app-id";
    env.PRIVY_APP_SECRET = "managed-privy-app-secret";
    env.FIREBLOCKS_API_KEY = "managed-fireblocks-key";
    env.FIREBLOCKS_API_SECRET = "managed-fireblocks-secret";
    env.CREDENTIAL_SECRET_STORE_BACKEND = "encrypted_db";
    env.CUSTODY_ENCRYPTION_KEY = Buffer.alloc(32, 13).toString("base64");
    env.CREDENTIAL_FINGERPRINT_PEPPER = "custody-setup-gate-fingerprint-pepper";
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedFixture();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>());
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    env.PRIVY_APP_ID = original.privyAppId;
    env.PRIVY_APP_SECRET = original.privyAppSecret;
    env.FIREBLOCKS_API_KEY = original.fireblocksApiKey;
    env.FIREBLOCKS_API_SECRET = original.fireblocksApiSecret;
    env.CREDENTIAL_SECRET_STORE_BACKEND = original.backend;
    env.CUSTODY_ENCRYPTION_KEY = original.encryptionKey;
    env.CREDENTIAL_FINGERPRINT_PEPPER = original.fingerprintPepper;
    env.SDP_DEPLOYMENT_MODE = original.deploymentMode;
    env.CUSTODY_PRIVATE_KEY = original.custodyPrivateKey;
    await clearKVStores(env);
  });

  it("refuses a Managed wallet in a Production project with custody_mode_not_allowed", async () => {
    const response = await createManagedWallet("production", "privy", "gate-prod-managed-wallet");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Privy Managed custody is not allowed in a production project.",
        details: { reason: "custody_mode_not_allowed" },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);
  });

  it("refuses a Managed wallet out of the release channel with custody_provider_not_in_release_channel", async () => {
    custodyReleaseChannel.outOfChannelMode = "managed";

    const response = await createManagedWallet("sandbox", "privy", "gate-managed-out-of-channel");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message:
          "The privy custody provider is not available in this release channel for managed custody.",
        details: { reason: "custody_provider_not_in_release_channel" },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);
  });

  it("submits and completes BYOK Privy in a Production project", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [] }));
    const connectionId = await submittedConnectionId(await submit("production", "gate-prod-byok"));
    stubSuccessfulPrivyInstallation(connectionId);

    const response = await complete("production", connectionId);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(completionBody("production", connectionId));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(
      await getDb(env).queryOne(
        "SELECT project_id, provider, status, provider_account_fingerprint FROM custody_connections WHERE id = ?",
        [connectionId]
      )
    ).toEqual({
      project_id: PROJECT_IDS.production,
      provider: "privy",
      status: "active",
      provider_account_fingerprint: await getPrivyProviderAccountFingerprint(APP_ID),
    });
  });

  it("creates a Managed Privy wallet in the project's own scope and sets up BYOK Privy beside it", async () => {
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: "wallet_setup_gate_managed",
      address: TEST_SOLANA_ADDRESSES.wallet2,
    });

    const managed = await createManagedWallet("sandbox", "privy", "gate-privy-first");

    expect(managed.status).toBe(201);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [] }));
    const connectionId = await submittedConnectionId(await submit("sandbox", "gate-sandbox-byok"));
    stubSuccessfulPrivyInstallation(connectionId);
    const completed = await complete("sandbox", connectionId);

    expect(completed.status).toBe(200);
    expect(await completed.json()).toEqual(completionBody("sandbox", connectionId));
    expect(
      await getDb(env).queryMany(
        "SELECT id, project_id, provider, status FROM custody_connections ORDER BY id"
      )
    ).toEqual([
      { id: connectionId, project_id: PROJECT_IDS.sandbox, provider: "privy", status: "active" },
    ]);
    expect(
      await getDb(env).queryMany(
        `SELECT wallet_id, public_key, organization_id, project_id, provider, environment,
                custody_config_id, custody_connection_id, status
         FROM custody_wallets ORDER BY custody_connection_id NULLS FIRST`
      )
    ).toEqual([
      {
        wallet_id: "privy_wallet_setup_gate_managed",
        public_key: TEST_SOLANA_ADDRESSES.wallet2,
        organization_id: ORGANIZATION_ID,
        project_id: PROJECT_IDS.sandbox,
        provider: "privy",
        environment: "sandbox",
        custody_config_id: null,
        custody_connection_id: null,
        status: "active",
      },
      {
        wallet_id: `privy_${PRIVY_WALLET_ID}`,
        public_key: PRIVY_WALLET_ADDRESS,
        organization_id: ORGANIZATION_ID,
        project_id: PROJECT_IDS.sandbox,
        provider: "privy",
        environment: "sandbox",
        custody_config_id: null,
        custody_connection_id: connectionId,
        status: "active",
      },
    ]);
  });

  it("creates a project's first and later Managed Fireblocks wallets with the deployment key, writing only the wallets", async () => {
    provisionFireblocksVaultMock
      .mockResolvedValueOnce({ vaultAccountId: "41", publicKey: TEST_SOLANA_ADDRESSES.wallet2 })
      .mockResolvedValueOnce({ vaultAccountId: "42", publicKey: TEST_SOLANA_ADDRESSES.wallet3 });

    const first = await createManagedWallet("sandbox", "fireblocks", "gate-fireblocks-first");
    const second = await createManagedWallet("sandbox", "fireblocks", "gate-fireblocks-second");

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(custodyWalletResponse.parse(await first.json()).data.wallet.walletId).toBe("fb_41");
    expect(custodyWalletResponse.parse(await second.json()).data.wallet.walletId).toBe("fb_42");
    expect(provisionFireblocksVaultMock).toHaveBeenCalledTimes(2);
    expect(provisionFireblocksVaultMock).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ orgId: ORGANIZATION_ID, apiKey: "managed-fireblocks-key" })
    );
    expect(await getDb(env).queryMany("SELECT id FROM custody_configs")).toEqual([]);
    expect(
      await getDb(env).queryMany(
        `SELECT wallet_id, public_key, project_id, provider, environment, custody_config_id,
                custody_connection_id
         FROM custody_wallets ORDER BY wallet_id`
      )
    ).toEqual(
      [
        { wallet_id: "fb_41", public_key: TEST_SOLANA_ADDRESSES.wallet2 },
        { wallet_id: "fb_42", public_key: TEST_SOLANA_ADDRESSES.wallet3 },
      ].map((wallet) => ({
        ...wallet,
        project_id: PROJECT_IDS.sandbox,
        provider: "fireblocks",
        environment: "sandbox",
        custody_config_id: null,
        custody_connection_id: null,
      }))
    );
  });

  it("records nothing when a Managed Fireblocks create fails at the provider, and a retry under a new key creates the wallet", async () => {
    provisionFireblocksVaultMock
      .mockRejectedValueOnce(new Error("vault account create failed"))
      .mockResolvedValueOnce({ vaultAccountId: "43", publicKey: TEST_SOLANA_ADDRESSES.wallet2 });

    const failed = await createManagedWallet("sandbox", "fireblocks", "gate-fireblocks-failed");

    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      error: {
        code: "PROVIDER_UNAVAILABLE",
        message: "Custody provider is temporarily unavailable",
      },
      meta: { requestId: expect.any(String) },
    });
    expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);

    // The failed create's 503 is stored under its key, so the caller retries with a new one.
    const retried = await createManagedWallet("sandbox", "fireblocks", "gate-fireblocks-retried");

    expect(retried.status).toBe(201);
    expect(custodyWalletResponse.parse(await retried.json()).data.wallet).toMatchObject({
      walletId: "fb_43",
      publicKey: TEST_SOLANA_ADDRESSES.wallet2,
    });
  });

  it("refuses Managed Fireblocks' first wallet under the setup rule, before any row or Provider call", async () => {
    await setOrganizationProviderOverrides(getDb(env), ORGANIZATION_ID, {
      custody: { fireblocks: false },
    });

    const response = await createManagedWallet("sandbox", "fireblocks", "gate-fireblocks-refused");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Fireblocks is turned off for this organization.",
        details: { reason: "provider_not_entitled" },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(provisionFireblocksVaultMock).not.toHaveBeenCalled();
    expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);
  });

  it("creates the project's one local wallet at the deployment key's address, and answers a second create with 409", async () => {
    const key = await generateTestLocalCustodyKey();
    env.SDP_DEPLOYMENT_MODE = "self_hosted";
    env.CUSTODY_PRIVATE_KEY = key.privateKeyBase58;

    const created = await createManagedWallet("sandbox", "local", "gate-local-first");

    expect(created.status).toBe(201);
    expect(custodyWalletResponse.parse(await created.json()).data.wallet).toMatchObject({
      walletId: key.address,
      publicKey: key.address,
    });

    const again = await createManagedWallet("sandbox", "local", "gate-local-second");

    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({
      error: { code: "CONFLICT", message: "The project already holds this local wallet" },
      meta: { requestId: expect.any(String) },
    });
    expect(
      await getDb(env).queryMany(
        `SELECT wallet_id, public_key, project_id, provider, custody_config_id, custody_connection_id
         FROM custody_wallets`
      )
    ).toEqual([
      {
        wallet_id: key.address,
        public_key: key.address,
        project_id: PROJECT_IDS.sandbox,
        provider: "local",
        custody_config_id: null,
        custody_connection_id: null,
      },
    ]);
  });

  it("refuses a local wallet outside a self-hosted deployment, even with a key set", async () => {
    env.CUSTODY_PRIVATE_KEY = (await generateTestLocalCustodyKey()).privateKeyBase58;

    const response = await createManagedWallet("sandbox", "local", "gate-local-managed-deployment");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: "PROVIDER_NOT_CONFIGURED",
        message: "Local is not configured for sandbox projects in this deployment.",
        details: { reason: "provider_not_configured" },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);
  });

  describe("refusal logging", () => {
    let warn: ReturnType<typeof spyOnWarn>;

    beforeEach(() => {
      warn = spyOnWarn();
      return () => {
        warn.mockRestore();
      };
    });

    it("refuses a local wallet in a Production project before any row or audit, logging it once", async () => {
      const response = await createManagedWallet("production", "local", "gate-local-production");

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Local Managed custody is not allowed in a production project.",
          details: { reason: "custody_mode_not_allowed" },
        },
        meta: { requestId: expect.any(String) },
      });
      expect(await custodyRows()).toEqual(NO_CUSTODY_ROWS);
      expect(await auditRows()).toEqual([]);
      expect(warn.mock.calls.filter((call) => call[1] === MANAGED_REFUSAL_EVENT)).toEqual([
        [
          {
            event: MANAGED_REFUSAL_EVENT,
            organization_id: ORGANIZATION_ID,
            project_id: PROJECT_IDS.production,
            environment: "production",
            provider: "local",
            mode: "managed",
            reason: "custody_mode_not_allowed",
          },
          MANAGED_REFUSAL_EVENT,
        ],
      ]);
    });

    it("reads a Production installation the gate refuses without logging, and logs its refused completion exactly once", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [] }));
      const connectionId = await submittedConnectionId(
        await submit("production", "gate-prod-read-then-complete")
      );
      custodyReleaseChannel.outOfChannelMode = "byok";

      const read = await getConnection("production", connectionId);

      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        data: {
          connection: {
            id: connectionId,
            provider: "privy",
            label: "Treasury Privy",
            status: "pending",
            completion: null,
            canComplete: false,
            canReplaceCredentials: false,
            canCancel: true,
            providerPolicy: { checkedAt: null, reason: "not_checked", status: "unknown" },
          },
        },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      expect(refusalLogs(warn)).toEqual([]);

      const completed = await complete("production", connectionId);

      expect(completed.status).toBe(403);
      expect(await completed.json()).toEqual(OUT_OF_CHANNEL_REFUSAL);
      expect(refusalLogs(warn)).toEqual([
        refusalLog("production", "privy", "byok", "custody_provider_not_in_release_channel"),
      ]);
    });

    it("replays a Production submission the gate refuses without logging, and logs a refused new submission exactly once", async () => {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [] }));
      await submittedConnectionId(await submit("production", "gate-prod-log-replay"));
      custodyReleaseChannel.outOfChannelMode = "byok";

      const replay = await submit("production", "gate-prod-log-replay");

      expect(replay.status).toBe(201);
      expect(refusalLogs(warn)).toEqual([]);

      const fresh = await submit("production", "gate-prod-log-fresh");

      expect(fresh.status).toBe(403);
      expect(await fresh.json()).toEqual(OUT_OF_CHANNEL_REFUSAL);
      expect(refusalLogs(warn)).toEqual([
        refusalLog("production", "privy", "byok", "custody_provider_not_in_release_channel"),
      ]);
    });
  });
});
