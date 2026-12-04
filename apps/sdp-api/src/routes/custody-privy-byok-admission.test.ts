import { CUSTODY_CONNECTION_LIFECYCLES } from "@sdp/types/custody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { custodyWalletResponse } from "@/openapi/paths/responses";
import * as custodyProvisioning from "@/services/custody/provisioning";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedProjectApiKey, type TestApiKeyMaterial } from "@/test/helpers/api-keys";
import {
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  type TestStoredProviderCredential,
} from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const provisionPrivyWalletMock = vi.spyOn(custodyProvisioning, "provisionPrivyWallet");

const ORGANIZATION_ID = "org_privy_byok_admission";
const PROJECT_ID = "prj_privy_byok_admission";
const USER_ID = "usr_privy_byok_admission";
const API_KEY: TestApiKeyMaterial = {
  id: "key_privy_byok_admission",
  raw: "sk_test_privy_byok_admission",
  prefix: "sk_test_priv",
};
const CACHED_API_KEY: SeededApiKey = {
  id: API_KEY.id,
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  grants: ALL_API_KEY_GRANTS,
  environment: "sandbox",
  rateLimitTier: "standard",
  allowedIps: null,
  status: "active",
  expiresAt: null,
};

async function seedActor(): Promise<void> {
  await getDb(env).batch([
    getDb(env)
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status)
         VALUES (?, ?, ?, 'individual', 'active')`
      )
      .bind(ORGANIZATION_ID, "Privy BYOK Admission", "privy-byok-admission"),
    getDb(env)
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, ?, 1, 'active')`
      )
      .bind(USER_ID, "privy-byok-admission@example.com"),
  ]);
  await seedDefaultProjects(getDb(env), {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  const keyHash = await seedProjectApiKey(getDb(env), env, {
    key: API_KEY,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    createdBy: USER_ID,
    grants: ALL_API_KEY_GRANTS,
  });
  await seedApiKeyRow(env, keyHash, CACHED_API_KEY);
}

function createManagedPrivyWallet(): Promise<Response> {
  return Promise.resolve(
    app.request(
      "/v1/wallets",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_KEY.raw}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "privy-byok-admission-managed",
        },
        body: JSON.stringify({ provider: "privy", label: "Treasury", purpose: "transfer" }),
      },
      env
    )
  );
}

const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const CONNECTION_ID = "cconn_privy_byok_admission";
const CUSTODY_ENCRYPTION_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";

async function seedPendingPrivyConnection(): Promise<void> {
  const db = getDb(env);
  const credential: TestStoredProviderCredential = {
    id: "pcred_privy_byok_admission",
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    label: "Stored Privy",
    stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "ciphertext" },
    displayMetadata: {},
    status: "pending",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
  };
  await insertTestStoredProviderCredential(db, credential);
  await insertTestCustodyConnection(db, {
    id: CONNECTION_ID,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    credential,
    status: "pending",
    setupMetadata: {},
    providerAccountFingerprint: null,
    lastCheckStatus: null,
    lastCheckAt: null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: SEEDED_AT,
  });
}

async function connectionStatus() {
  const row = await getDb(env).queryOne("SELECT status FROM custody_connections WHERE id = ?", [
    CONNECTION_ID,
  ]);
  return z.object({ status: z.enum(CUSTODY_CONNECTION_LIFECYCLES) }).parse(row).status;
}

describe("Managed Privy beside BYOK Privy", () => {
  const original = {
    appId: env.PRIVY_APP_ID,
    appSecret: env.PRIVY_APP_SECRET,
    encryptionKey: env.CUSTODY_ENCRYPTION_KEY,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedActor();
    env.PRIVY_APP_ID = "managed-app-id";
    env.PRIVY_APP_SECRET = "managed-app-secret";
    env.CUSTODY_ENCRYPTION_KEY = CUSTODY_ENCRYPTION_KEY;
  });

  afterEach(async () => {
    env.PRIVY_APP_ID = original.appId;
    env.PRIVY_APP_SECRET = original.appSecret;
    env.CUSTODY_ENCRYPTION_KEY = original.encryptionKey;
    await clearKVStores(env);
  });

  it("creates the first Managed Privy wallet and its config in a project that also holds a pending Privy Connection", async () => {
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: "wallet_side_by_side",
      address: TEST_SOLANA_ADDRESSES.wallet2,
    });
    await seedPendingPrivyConnection();

    const response = await createManagedPrivyWallet();

    expect(response.status).toBe(201);
    const body: unknown = await response.json();
    expect(body).toEqual({
      data: {
        wallet: {
          id: expect.any(String),
          custodyConfigId: expect.any(String),
          isRuntimeExecutionAllowed: true,
          walletId: "privy_wallet_side_by_side",
          publicKey: TEST_SOLANA_ADDRESSES.wallet2,
          label: "Treasury",
          purpose: "transfer",
          status: "active",
          createdAt: expect.any(String),
        },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    const configId = required(custodyWalletResponse.parse(body).data.wallet.custodyConfigId);
    expect(
      await getDb(env).queryOne(
        "SELECT project_id, provider, status FROM custody_configs WHERE id = ?",
        [configId]
      )
    ).toEqual({ project_id: PROJECT_ID, provider: "privy", status: "active" });
    expect(provisionPrivyWalletMock).toHaveBeenCalledOnce();
    expect(await connectionStatus()).toBe("pending");
  });
});
