import { generateKeyPairSync } from "node:crypto";
import { SigningError } from "@sdp/custody/signing";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { hashString } from "@sdp/payments/hash";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { custodyWalletResponse } from "@/openapi/paths/responses";
import { getLogger } from "@/runtime/logger";
import * as custodyProvisioning from "@/services/custody/provisioning";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { insertTestCustodyConfigRow } from "@/test/helpers/custody";
import {
  insertTestStoredProviderCredential,
  seedTestFireblocksConnection,
  seedTestPrivyConnection,
  writeTestPrivyCredentialSecret,
} from "@/test/helpers/custody-connections";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

const provisionPrivyWalletMock = vi.spyOn(custodyProvisioning, "provisionPrivyWallet");

const ORGANIZATION_ID = "org_custody_connection_wallets";
const PROJECT_ID = "prj_custody_connection_wallets";
const USER_ID = "usr_custody_connection_wallets";
const CONFIG_ID = "cust_cfg_connection_wallets";
const CREDENTIAL_ID = "pcred_connection_wallets";
const CONNECTION_ID = "cconn_connection_wallets";
const FIRST_WALLET_RECORD_ID = "cwlt_connection_wallets_first";
const FIRST_WALLET_ID = "privy_connection_wallets_first";
const SECOND_WALLET_RECORD_ID = "cwlt_connection_wallets_second";
const SECOND_WALLET_ID = "privy_connection_wallets_second";
const CREATED_PUBLIC_KEY = TEST_SOLANA_ADDRESSES.wallet3;
const PRIVY_APP_ID = "connection-wallets-app";
const PRIVY_APP_SECRET = "connection-wallets-secret";
const API_KEY = {
  id: "key_custody_connection_wallets",
  raw: "sk_test_custody_connection_wallets",
  prefix: "sk_test_ccw",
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

const original = {
  encryptionKey: env.CUSTODY_ENCRYPTION_KEY,
  privyAppId: env.PRIVY_APP_ID,
  privyAppSecret: env.PRIVY_APP_SECRET,
};

async function seedFixture(): Promise<void> {
  const keyHash = await hashString(API_KEY.raw, env.API_KEY_PEPPER);
  await seedApiKeyRow(env, keyHash, CACHED_API_KEY);
  await getDb(env).batch([
    getDb(env)
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'enterprise', 'active')"
      )
      .bind(ORGANIZATION_ID, "Connection wallets", "connection-wallets"),
    getDb(env)
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(USER_ID, "connection-wallets@example.com"),
  ]);
  await seedDefaultProjects(getDb(env), {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  const stored = await writeTestPrivyCredentialSecret(env, {
    organizationId: ORGANIZATION_ID,
    credentialId: CREDENTIAL_ID,
    appId: PRIVY_APP_ID,
    appSecret: PRIVY_APP_SECRET,
  });
  await getDb(env).transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO api_keys (
         id, organization_id, project_id, created_by, name, key_prefix,
         key_hash, grants, status
       ) VALUES (?, ?, ?, ?, 'Test', ?, ?, ?, 'active')`,
      [
        API_KEY.id,
        ORGANIZATION_ID,
        PROJECT_ID,
        USER_ID,
        API_KEY.prefix,
        keyHash,
        ALL_API_KEY_GRANTS,
      ]
    );
    await insertTestCustodyConfigRow(tx, {
      id: CONFIG_ID,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      provider: "para",
      configEncrypted: "test",
      status: "active",
    });
    await seedTestPrivyConnection(tx, {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      connectionId: CONNECTION_ID,
      credentialId: CREDENTIAL_ID,
      createdBy: USER_ID,
      stored,
      providerAccountFingerprint: `sha256:${CREDENTIAL_ID}`,
      lastCheckStatus: "success",
      wallets: [
        {
          id: FIRST_WALLET_RECORD_ID,
          walletId: FIRST_WALLET_ID,
          publicKey: TEST_SOLANA_ADDRESSES.wallet1,
          label: "First",
          purpose: null,
          status: "active",
        },
        {
          id: SECOND_WALLET_RECORD_ID,
          walletId: SECOND_WALLET_ID,
          publicKey: TEST_SOLANA_ADDRESSES.wallet2,
          label: "Second",
          purpose: null,
          status: "active",
        },
      ],
      defaultCustodyWalletId: FIRST_WALLET_RECORD_ID,
    });
  });
}

const BYOK_OUT_OF_CHANNEL_REFUSAL = {
  error: {
    code: "FORBIDDEN",
    message:
      "The privy custody provider is not available in this release channel for byok custody.",
    details: { reason: "custody_provider_not_in_release_channel" },
  },
  meta: { requestId: expect.any(String) },
};

async function request(path: string, method: "POST" | "DELETE", body: unknown): Promise<Response> {
  return app.request(
    `/v1/wallets${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${API_KEY.raw}`,
        "Content-Type": "application/json",
        "x-request-id": "wallet-creation-audit-request",
      },
      body: JSON.stringify(body),
    },
    env
  );
}

describe("Connection-owned wallet control plane", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    provisionPrivyWalletMock.mockReset();
    custodyReleaseChannel.outOfChannelMode = null;
    env.CUSTODY_ENCRYPTION_KEY = Buffer.alloc(32, 19).toString("base64");
    env.PRIVY_APP_ID = "managed-privy-app-id";
    env.PRIVY_APP_SECRET = "managed-privy-app-secret";
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedFixture();
  });

  afterEach(async () => {
    env.CUSTODY_ENCRYPTION_KEY = original.encryptionKey;
    env.PRIVY_APP_ID = original.privyAppId;
    env.PRIVY_APP_SECRET = original.privyAppSecret;
    await clearKVStores(env);
  });

  it("creates an additional wallet under the named Connection", async () => {
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: "created_wallet",
      address: CREATED_PUBLIC_KEY,
    });

    const response = await request("", "POST", {
      connectionId: CONNECTION_ID,
      label: "Treasury",
      purpose: "transfer",
    });

    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json).toEqual({
      data: {
        wallet: {
          id: expect.any(String),
          custodyConnectionId: CONNECTION_ID,
          isRuntimeExecutionAllowed: true,
          walletId: "privy_created_wallet",
          publicKey: CREATED_PUBLIC_KEY,
          label: "Treasury",
          purpose: "transfer",
          status: "active",
          createdAt: expect.any(String),
        },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    const body = custodyWalletResponse.parse(json);
    const audit = await getDb(env).queryOne<{
      api_key_id: string;
      request_id: string;
      resource_id: string;
      metadata: string;
    }>(
      "SELECT api_key_id, request_id, resource_id, metadata FROM audit_logs WHERE resource_type = 'custody_wallet' AND action = 'create'"
    );
    assert(audit, "Wallet creation outcome must exist");
    expect(audit).toMatchObject({
      api_key_id: API_KEY.id,
      request_id: response.headers.get("x-request-id"),
      resource_id: body.data.wallet.id,
    });
    expect(audit.request_id).toMatch(/^req_/);
    expect(audit.request_id).not.toBe("wallet-creation-audit-request");
    expect(z.record(z.string(), z.json()).parse(JSON.parse(audit.metadata))).toMatchObject({
      event: "custody_wallet_created",
      auditPhase: "outcome",
      auditIntentId: expect.any(String),
      connectionId: CONNECTION_ID,
      custodyWalletId: body.data.wallet.id,
      walletId: "privy_created_wallet",
      creationReason: "wallet_api",
    });
    expect(JSON.stringify(audit)).not.toContain("connection-wallets-secret");

    expect(provisionPrivyWalletMock).toHaveBeenCalledOnce();
    expect(provisionPrivyWalletMock).toHaveBeenCalledWith(
      env,
      { credentialRequest: true },
      { appId: PRIVY_APP_ID, appSecret: PRIVY_APP_SECRET }
    );

    const persisted = await getDb(env)
      .prepare(
        `SELECT custody_config_id, custody_connection_id, wallet_id
         FROM custody_wallets WHERE id = ?`
      )
      .bind(body.data.wallet.id)
      .first<{
        custody_config_id: string | null;
        custody_connection_id: string | null;
        wallet_id: string;
      }>();
    expect(persisted).toEqual({
      custody_config_id: null,
      custody_connection_id: CONNECTION_ID,
      wallet_id: "privy_created_wallet",
    });
  });

  it("does not call the Provider when the wallet creation intent cannot persist", async () => {
    const db = getDb(env);
    const before = await walletCount();
    await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT fail_wallet_create_intent
      CHECK (metadata::jsonb->>'auditPhase' IS DISTINCT FROM 'intent') NOT VALID`);
    try {
      const response = await request("", "POST", { connectionId: CONNECTION_ID });
      expect(response.status).toBe(500);
      expect(provisionPrivyWalletMock).not.toHaveBeenCalled();
      expect(await walletCount()).toBe(before);
    } finally {
      await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT fail_wallet_create_intent");
    }
  });

  it("returns the created wallet when outcome persistence fails and retains the audit intent", async () => {
    const db = getDb(env);
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: "outcome_unavailable",
      address: CREATED_PUBLIC_KEY,
    });
    await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT fail_wallet_create_outcome
      CHECK (metadata::jsonb->>'auditPhase' IS DISTINCT FROM 'outcome') NOT VALID`);
    const failureLog = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    try {
      const response = await request("", "POST", { connectionId: CONNECTION_ID });
      expect(response.status).toBe(201);
      const { data } = custodyWalletResponse.parse(await response.json());
      expect(
        await db.queryOne(
          "SELECT custody_config_id, custody_connection_id, wallet_id FROM custody_wallets WHERE id = ?",
          [data.wallet.id]
        )
      ).toEqual({
        custody_config_id: null,
        custody_connection_id: CONNECTION_ID,
        wallet_id: "privy_outcome_unavailable",
      });
      expect(
        await db.queryOne(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'intent'"
        )
      ).toEqual({ count: 1 });
      expect(
        await db.queryOne(
          "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'outcome'"
        )
      ).toEqual({ count: 0 });
      expect(failureLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "audit_critical_outcome_persistence_failed",
          auditIntentId: expect.any(String),
        }),
        expect.any(String)
      );
    } finally {
      failureLog.mockRestore();
      await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT fail_wallet_create_outcome");
    }
  });

  it("persists a wallet when its Connection moves to a replacement Credential during Provider creation", async () => {
    let markProviderCreationStarted!: () => void;
    const providerCreationStarted = new Promise<void>((resolve) => {
      markProviderCreationStarted = resolve;
    });
    let releaseProviderCreation!: () => void;
    const providerCreationReleased = new Promise<void>((resolve) => {
      releaseProviderCreation = resolve;
    });
    provisionPrivyWalletMock.mockImplementationOnce(async () => {
      markProviderCreationStarted();
      await providerCreationReleased;
      return {
        walletId: "rotated_credential",
        address: CREATED_PUBLIC_KEY,
      };
    });

    const creation = request("", "POST", { connectionId: CONNECTION_ID });
    await providerCreationStarted;
    const rotatedCredentialId = "pcred_connection_wallets_rotated";
    const replacementSecret = await writeTestPrivyCredentialSecret(env, {
      organizationId: ORGANIZATION_ID,
      credentialId: rotatedCredentialId,
      appId: PRIVY_APP_ID,
      appSecret: PRIVY_APP_SECRET,
    });
    try {
      await getDb(env).transaction(async (tx) => {
        await insertTestStoredProviderCredential(tx, {
          id: rotatedCredentialId,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          provider: "privy",
          label: "Rotated Privy",
          stored: replacementSecret,
          displayMetadata: {},
          status: "active",
          credentialVersion: 2,
          rotatedFromProviderCredentialId: CREDENTIAL_ID,
          lastValidatedAt: null,
          deactivatedAt: null,
          createdBy: USER_ID,
        });
        await tx.execute(
          `UPDATE custody_connections
           SET provider_credential_id = ?, updated_at = sdp_iso_now()
           WHERE id = ?`,
          [rotatedCredentialId, CONNECTION_ID]
        );
        await tx.execute(
          `UPDATE provider_credentials
           SET status = 'retired', secret_retention_expires_at = '2099-01-01T00:00:00.000Z',
               updated_at = sdp_iso_now()
           WHERE id = ?`,
          [CREDENTIAL_ID]
        );
      });
    } finally {
      releaseProviderCreation();
    }

    const response = await creation;

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      data: {
        wallet: {
          custodyConnectionId: CONNECTION_ID,
          walletId: "privy_rotated_credential",
        },
      },
    });
  });

  it("rejects Connection wallet creation before Provider access when entitlement is revoked", async () => {
    await setPrivyEntitlement(false);
    const before = await walletCount();

    const response = await request("", "POST", { connectionId: CONNECTION_ID });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(provisionPrivyWalletMock).not.toHaveBeenCalled();
    expect(await walletCount()).toBe(before);
  });

  it("refuses a Connection wallet out of the release channel before any Provider call", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    const before = await walletCount();
    const outOfChannel = await request("", "POST", { connectionId: CONNECTION_ID });
    expect(outOfChannel.status).toBe(403);
    expect(await outOfChannel.json()).toEqual(BYOK_OUT_OF_CHANNEL_REFUSAL);
    expect(provisionPrivyWalletMock).not.toHaveBeenCalled();
    expect(await walletCount()).toBe(before);
  });

  it("creates a provider-only wallet under the Managed config it makes, never under the Connection", async () => {
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: "managed_wallet",
      address: CREATED_PUBLIC_KEY,
    });

    const response = await request("", "POST", {
      provider: "privy",
      label: "Managed",
      purpose: "transfer",
    });

    expect(response.status).toBe(201);
    const json: unknown = await response.json();
    expect(json).toEqual({
      data: {
        wallet: {
          id: expect.any(String),
          custodyConfigId: expect.any(String),
          isRuntimeExecutionAllowed: true,
          walletId: "privy_managed_wallet",
          publicKey: CREATED_PUBLIC_KEY,
          label: "Managed",
          purpose: "transfer",
          status: "active",
          createdAt: expect.any(String),
        },
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
    const configId = required(custodyWalletResponse.parse(json).data.wallet.custodyConfigId);
    expect(
      await getDb(env).queryOne("SELECT provider, status FROM custody_configs WHERE id = ?", [
        configId,
      ])
    ).toEqual({ provider: "privy", status: "active" });
    // The deployment's Managed account, never the Connection's credential.
    expect(provisionPrivyWalletMock).toHaveBeenCalledExactlyOnceWith(env, {});
    expect(
      await getDb(env).queryMany(
        "SELECT id FROM custody_wallets WHERE custody_connection_id = ? ORDER BY id",
        [CONNECTION_ID]
      )
    ).toEqual([{ id: FIRST_WALLET_RECORD_ID }, { id: SECOND_WALLET_RECORD_ID }]);
  });

  it("refuses wallet creation under a Connection that is no longer active", async () => {
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'deactivated', deactivated_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(CONNECTION_ID)
      .run();
    const before = await walletCount();

    const response = await request("", "POST", { connectionId: CONNECTION_ID });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "CONFLICT", message: "Custody Connection is unavailable" },
      meta: { requestId: expect.any(String) },
    });
    expect(provisionPrivyWalletMock).not.toHaveBeenCalled();
    expect(await walletCount()).toBe(before);
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' IS NOT NULL"
      )
    ).toEqual({ count: 0 });
  });

  it("maps an ambiguous Provider result to 503 without a local row", async () => {
    const orphanRiskLog = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    provisionPrivyWalletMock.mockRejectedValueOnce(
      new Error("raw Provider response with connection-wallets-secret")
    );
    const before = await walletCount();

    const response = await request("", "POST", { connectionId: CONNECTION_ID });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "PROVIDER_UNAVAILABLE" },
    });
    expect(await walletCount()).toBe(before);
    expect(provisionPrivyWalletMock).toHaveBeenCalledOnce();
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'intent'"
      )
    ).toEqual({ count: 1 });
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'outcome'"
      )
    ).toEqual({ count: 0 });
    expect(orphanRiskLog).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "provider_result_unknown" }),
      "custody_wallet_orphan_risk"
    );
    expect(JSON.stringify(orphanRiskLog.mock.calls)).not.toContain("connection-wallets-secret");
    orphanRiskLog.mockRestore();
  });

  it("does not report a conclusive Provider rejection as orphan risk", async () => {
    const orphanRiskLog = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
    provisionPrivyWalletMock.mockRejectedValueOnce(
      new SigningError("invalid credentials", "PROVIDER_CREDENTIAL_INVALID")
    );

    const response = await request("", "POST", { connectionId: CONNECTION_ID });

    expect(response.status).toBe(503);
    const outcome = await getDb(env).queryOne<{ status: string; metadata: string }>(
      "SELECT status, metadata FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'outcome'"
    );
    assert(outcome, "Provider rejection outcome must exist");
    expect(outcome.status).toBe("failure");
    expect(z.record(z.string(), z.json()).parse(JSON.parse(outcome.metadata))).toMatchObject({
      result: "failed",
      reason: "provider_rejected",
    });
    expect(orphanRiskLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: "provider_result_unknown" }),
      "custody_wallet_orphan_risk"
    );
    orphanRiskLog.mockRestore();
  });

  it("leaves the audit intent open when Fireblocks answers a vault create without its id", async () => {
    await seedFireblocksConnection();
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({}));

    const response = await request("", "POST", { connectionId: "cconn_connection_wallets_fb" });

    expect(response.status).toBe(503);
    expect(fetch).toHaveBeenCalledOnce();
    expect(
      await getDb(env).queryMany(
        `SELECT metadata::jsonb->>'auditPhase' AS phase,
                metadata::jsonb->'target'->>'resourceType' AS target
         FROM audit_logs WHERE metadata::jsonb->>'auditPhase' IS NOT NULL`
      )
    ).toEqual([{ phase: "intent", target: "custody_wallet" }]);
    fetch.mockRestore();
  });

  it("maps known Provider success plus persistence failure to 500", async () => {
    provisionPrivyWalletMock.mockResolvedValueOnce({
      walletId: FIRST_WALLET_ID,
      address: TEST_SOLANA_ADDRESSES.wallet1,
    });
    const before = await walletCount();

    const response = await request("", "POST", { connectionId: CONNECTION_ID });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
    expect(await walletCount()).toBe(before);
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'intent'"
      )
    ).toEqual({ count: 1 });
    expect(
      await getDb(env).queryOne(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb->>'auditPhase' = 'outcome'"
      )
    ).toEqual({ count: 0 });
  });

  it("returns static unsupported deletion before release-channel gates", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";

    const response = await request("", "DELETE", {
      walletId: FIRST_WALLET_ID,
      provider: "privy",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: "Wallet deletion not supported for provider: privy",
      },
    });
    expect(
      await getDb(env)
        .prepare("SELECT status FROM custody_wallets WHERE id = ?")
        .bind(FIRST_WALLET_RECORD_ID)
        .first()
    ).toEqual({ status: "active" });
    expect(provisionPrivyWalletMock).not.toHaveBeenCalled();
  });
});

async function walletCount(): Promise<number> {
  return required(
    await getDb(env)
      .prepare("SELECT COUNT(*)::int AS count FROM custody_wallets")
      .first<{ count: number }>()
  ).count;
}

async function setPrivyEntitlement(entitled: boolean): Promise<void> {
  await getDb(env)
    .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
    .bind(JSON.stringify({ providerOverrides: { custody: { privy: entitled } } }), ORGANIZATION_ID)
    .run();
}

async function seedFireblocksConnection(): Promise<void> {
  await getDb(env)
    .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
    .bind(JSON.stringify({ providerOverrides: { custody: { fireblocks: true } } }), ORGANIZATION_ID)
    .run();
  await seedTestFireblocksConnection(env, {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    connectionId: "cconn_connection_wallets_fb",
    credentialId: "pcred_connection_wallets_fb",
    createdBy: USER_ID,
    apiKey: crypto.randomUUID(),
    apiSecretPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
    wallet: {
      id: "cwlt_connection_wallets_fb",
      vaultAccountId: "42",
      publicKey: TEST_SOLANA_ADDRESSES.wallet3,
      purpose: null,
    },
  });
}
