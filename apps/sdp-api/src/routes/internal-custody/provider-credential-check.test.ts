import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { AppError, internalError } from "@/lib/errors";
import type { JsonValue } from "@/lib/idempotency";
import { mapErrorStatusCode } from "@/lib/response";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { getLogger } from "@/runtime/logger";
import { AuditService } from "@/services/audit.service";
import * as safeProxyCredentials from "@/services/custody/safe-proxy-credentials";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedByokCustodyWallet, seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import {
  activateTestCustodyConnection,
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  type TestStoredProviderCredential,
  testSecretManagerCredential,
} from "@/test/helpers/custody-connections";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { fromProvider, safeProxyBase } from "@/test/helpers/safe-proxy";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { internalCustody } from "./index";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

let clerkToken: string;

const ORGANIZATION_ID = "org_test_provider_credential_installation";
const PROJECT_ID = "prj_provider_credential_installation";
const USER_ID = "usr_test_provider_credential_installation";
const CREDENTIAL_ID = "pcred_provider_credential_installation";
const CONNECTION_ID = "cconn_provider_credential_installation";
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const INSTALLATION_COMPLETED_EVENT = "sdp_api_provider_credential_installation_completed";
const WALLET_LABEL = "Treasury Wallet";
const PRIVY_WALLET_ID = "wallet-provider-credential-installation";
const PRIVY_WALLET_ADDRESS = TEST_SOLANA_ADDRESSES.wallet1;
const PRIVY_EXTERNAL_ID = `sdp_${CONNECTION_ID}`;
const PRIVY_IDEMPOTENCY_KEY = `sdp_install_${CONNECTION_ID}`;
const PRIVY_WALLETS_URL = `${safeProxyBase("privy", "devnet")}/v1/wallets`;
const PRIVY_EXTERNAL_WALLET_URL = `${PRIVY_WALLETS_URL}/ext_wal_${PRIVY_EXTERNAL_ID}`;
const CREDENTIAL_REF = testSecretManagerCredential(CREDENTIAL_ID).secretVersionRef;
// The Privy app fingerprint the pending credential row recorded at submission.
const PROVIDER_ACCOUNT_FINGERPRINT =
  "sha256:227b73d3e3e9e6717d2c6f6500f88386b11130922ae7320de715a6ca237f3296";

type RouteAction = "complete" | "cancel";

const completionSchema = z.object({
  data: z.object({ completion: z.object({ attemptedAt: z.string() }) }),
});

function privyJson(body: JsonValue, status: number): Response {
  return fromProvider(body, { status });
}

function privyWalletResponse(externalId: string): Response {
  return privyJson(
    {
      id: PRIVY_WALLET_ID,
      address: PRIVY_WALLET_ADDRESS,
      chain_type: "solana",
      external_id: externalId,
    },
    200
  );
}

function successfulPrivyFetch(connectionId: string) {
  const externalId = `sdp_${connectionId}`;
  const providerFetch = vi
    .fn()
    .mockResolvedValueOnce(privyJson({ data: [], next_cursor: null }, 200))
    .mockResolvedValueOnce(privyWalletResponse(externalId));
  vi.stubGlobal("fetch", providerFetch);
  return providerFetch;
}

function buildApp() {
  const token = clerkToken;
  const app = new Hono<{ Bindings: Env }>();

  app.use("*", kvStoreMiddleware());
  app.use("*", async (c, next) => {
    c.set("requestId", "req_provider_credential_installation");
    await next();
  });
  app.route("/internal/dashboard/custody", internalCustody);
  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(
        {
          error: error.toResponse().error,
          meta: { requestId: c.get("requestId") },
        },
        mapErrorStatusCode(error.statusCode)
      );
    }
    throw error;
  });

  return { app, token };
}

async function seedPendingInstallation(options: {
  projectId: string;
  credentialId: string;
  connectionId: string;
  walletLabel: string;
}): Promise<void> {
  const db = getDb(env);
  const credential: TestStoredProviderCredential = {
    id: options.credentialId,
    organizationId: ORGANIZATION_ID,
    projectId: options.projectId,
    provider: "privy",
    label: "Treasury Privy",
    credentialFingerprint: PROVIDER_ACCOUNT_FINGERPRINT,
    displayMetadata: { appIdSuffix: "1234" },
    status: "pending",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
  };
  await insertTestStoredProviderCredential(db, credential);
  await insertTestCustodyConnection(db, {
    id: options.connectionId,
    organizationId: ORGANIZATION_ID,
    projectId: options.projectId,
    provider: "privy",
    credential,
    status: "pending",
    setupMetadata: { pendingWalletLabel: options.walletLabel },
    providerAccountFingerprint: null,
    fireblocksVaultAccountId: null,
    lastCheckStatus: null,
    lastCheckAt: null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: SEEDED_AT,
  });
}

async function seedActiveFingerprintConnection(options: {
  projectId: string;
  credentialId: string;
  connectionId: string;
  fingerprint: string;
}): Promise<void> {
  const custodyWalletId = `cwlt_existing_${options.connectionId}`;
  const db = getDb(env);
  const credential: TestStoredProviderCredential = {
    id: options.credentialId,
    organizationId: ORGANIZATION_ID,
    projectId: options.projectId,
    provider: "privy",
    label: "Existing Privy",
    credentialFingerprint: options.fingerprint,
    displayMetadata: {},
    status: "active",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
  };
  await insertTestStoredProviderCredential(db, credential);
  await insertTestCustodyConnection(db, {
    id: options.connectionId,
    organizationId: ORGANIZATION_ID,
    projectId: options.projectId,
    provider: "privy",
    credential,
    status: "failed",
    setupMetadata: {},
    providerAccountFingerprint: options.fingerprint,
    fireblocksVaultAccountId: null,
    lastCheckStatus: "failed",
    lastCheckAt: SEEDED_AT,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
    createdBy: USER_ID,
    createdAt: SEEDED_AT,
  });
  await seedByokCustodyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: options.projectId,
    provider: "privy",
    custodyConnectionId: options.connectionId,
    id: custodyWalletId,
    walletId: `existing-wallet-${options.connectionId}`,
    publicKey: `existing-address-${options.connectionId}`,
  });
  await activateTestCustodyConnection(db, {
    connectionId: options.connectionId,
    custodyWalletId,
    providerAccountFingerprint: options.fingerprint,
  });
}

async function seedManagedWallet(): Promise<void> {
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    id: "cwlt_provider_credential_installation_managed",
    walletId: "managed-wallet",
    publicKey: "managed-wallet-address",
  });
}

async function installationRequest(
  app: Hono<{ Bindings: Env }>,
  token: string,
  action: RouteAction,
  options: { connectionId: string; projectId: string }
): Promise<Response> {
  return app.request(
    `/internal/dashboard/custody/connections/${options.connectionId}/${action}-installation`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": options.projectId,
      },
    },
    env
  );
}

async function getInstallation(
  app: Hono<{ Bindings: Env }>,
  token: string | null,
  options: { connectionId: string; projectId: string }
): Promise<Response> {
  return app.request(
    `/internal/dashboard/custody/connections/${options.connectionId}`,
    {
      headers: {
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
        "X-Project-ID": options.projectId,
      },
    },
    env
  );
}

async function getState(connectionId: unknown): Promise<{
  credential_status: string;
  connection_status: string;
  setup_metadata: Record<string, unknown>;
  provider_account_fingerprint: string | null;
  last_check_status: string | null;
  last_check_at: string | null;
  last_check_failure_code: string | null;
  activated_at: string | null;
  deactivated_at: string | null;
}> {
  const state = await getDb(env)
    .prepare(
      `SELECT pc.status AS credential_status,
              c.status AS connection_status, c.setup_metadata,
              c.provider_account_fingerprint, c.last_check_status,
              c.last_check_at, c.last_check_failure_code,
              c.activated_at, c.deactivated_at
       FROM custody_connections c
       JOIN provider_credentials pc ON pc.id = c.provider_credential_id
       WHERE c.id = ?`
    )
    .bind(connectionId)
    .first<{
      credential_status: string;
      connection_status: string;
      setup_metadata: Record<string, unknown>;
      provider_account_fingerprint: string | null;
      last_check_status: string | null;
      last_check_at: string | null;
      last_check_failure_code: string | null;
      activated_at: string | null;
      deactivated_at: string | null;
    }>();
  if (!state) throw new Error("Installation state not found");
  return state;
}

describe("exact Custody Connection installation routes", () => {
  const original = { deploymentMode: env.SDP_DEPLOYMENT_MODE };

  beforeEach(async () => {
    custodyReleaseChannel.outOfChannelMode = null;
    await seedTestDatabase(env);
    await clearKVStores(env);
    env.SDP_DEPLOYMENT_MODE = "managed";
    clerkToken = await seedCustodyAdmin(env, {
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      tier: "individual",
    });
    await seedPendingInstallation({
      projectId: PROJECT_ID,
      credentialId: CREDENTIAL_ID,
      connectionId: CONNECTION_ID,
      walletLabel: WALLET_LABEL,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    env.SDP_DEPLOYMENT_MODE = original.deploymentMode;
    await clearKVStores(env);
  });

  it("persists the reviewer quorum on the first wallet and clears pending settings", async () => {
    const db = getDb(env);
    await db.execute("UPDATE custody_connections SET setup_metadata=?::jsonb WHERE id=?", [
      JSON.stringify({
        pendingSigning: { signingMode: "approval_required", privyOwnerId: "quorum" },
      }),
      CONNECTION_ID,
    ]);
    const providerFetch = vi
      .fn()
      .mockResolvedValueOnce(privyJson({ data: [], next_cursor: null }, 200))
      .mockResolvedValueOnce(
        privyJson(
          {
            id: PRIVY_WALLET_ID,
            address: PRIVY_WALLET_ADDRESS,
            chain_type: "solana",
            external_id: PRIVY_EXTERNAL_ID,
            owner_id: "quorum",
            additional_signers: [],
          },
          200
        )
      );
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();
    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(JSON.parse(providerFetch.mock.calls[1][1].body)).toMatchObject({ owner_id: "quorum" });
    expect(
      await db.queryOne(
        "SELECT w.signing_mode,w.privy_owner_id,c.setup_metadata FROM custody_wallets w JOIN custody_connections c ON c.id=w.custody_connection_id WHERE c.id=?",
        [CONNECTION_ID]
      )
    ).toMatchObject({
      signing_mode: "approval_required",
      privy_owner_id: "quorum",
      setup_metadata: {},
    });
  });

  it("completes an exact Connection and replays terminal success out of channel beside an untouched Managed Config", async () => {
    const info = vi.spyOn(getLogger(), "info");
    await seedManagedWallet();
    const providerFetch = successfulPrivyFetch(CONNECTION_ID);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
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
      meta: {
        requestId: "req_provider_credential_installation",
        timestamp: expect.any(String),
      },
    });
    // The account check, then the create, both under the stored credential: no external-ID
    // lookup before the POST.
    expect(providerFetch.mock.calls).toEqual([
      [
        PRIVY_WALLETS_URL,
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ "sdp-credential-ref": CREDENTIAL_REF }),
        }),
      ],
      [
        PRIVY_WALLETS_URL,
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "sdp-credential-ref": CREDENTIAL_REF,
            "privy-idempotency-key": PRIVY_IDEMPOTENCY_KEY,
          }),
          body: JSON.stringify({ chain_type: "solana", external_id: PRIVY_EXTERNAL_ID }),
        }),
      ],
    ]);

    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "active",
      connection_status: "active",
      setup_metadata: {},
      provider_account_fingerprint: PROVIDER_ACCOUNT_FINGERPRINT,
      last_check_status: "success",
      last_check_failure_code: null,
      activated_at: expect.any(String),
    });
    expect(
      await getDb(env).queryMany(
        `SELECT id, wallet_id, public_key, label, custody_connection_id, status
         FROM custody_wallets
         ORDER BY custody_connection_id NULLS FIRST, id`
      )
    ).toEqual([
      {
        id: "cwlt_provider_credential_installation_managed",
        wallet_id: "managed-wallet",
        public_key: "managed-wallet-address",
        label: null,
        custody_connection_id: null,
        status: "active",
      },
      {
        id: expect.any(String),
        wallet_id: `privy_${PRIVY_WALLET_ID}`,
        public_key: PRIVY_WALLET_ADDRESS,
        label: WALLET_LABEL,
        custody_connection_id: CONNECTION_ID,
        status: "active",
      },
    ]);

    custodyReleaseChannel.outOfChannelMode = "byok";
    providerFetch.mockClear();
    const auditAdmission = vi
      .spyOn(AuditService.prototype, "beginCritical")
      .mockRejectedValue(internalError());
    const replay = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "active" },
        connectionId: CONNECTION_ID,
        completion: {
          status: "success",
          attemptedAt: completionSchema.parse(body).data.completion.attemptedAt,
        },
      },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(
      (
        await getInstallation(app, token, {
          connectionId: CONNECTION_ID,
          projectId: PROJECT_ID,
        })
      ).status
    ).toBe(200);
    expect(auditAdmission).not.toHaveBeenCalled();
    expect(info.mock.calls.filter((call) => call[1] === INSTALLATION_COMPLETED_EVENT)).toEqual([
      [
        expect.objectContaining({
          event: INSTALLATION_COMPLETED_EVENT,
          provider: "privy",
          cluster: CLUSTER_BY_SDP_ENVIRONMENT.sandbox,
          outcome: "success",
          failure_code: undefined,
          connection_id: CONNECTION_ID,
        }),
        INSTALLATION_COMPLETED_EVENT,
      ],
    ]);
  });

  it("keeps completion successful and replayable when its audit outcome cannot be persisted", async () => {
    const completeCritical = vi
      .spyOn(AuditService.prototype, "completeCritical")
      .mockResolvedValue(false);
    const providerFetch = successfulPrivyFetch(CONNECTION_ID);
    const { app, token } = buildApp();

    const completed = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    const replay = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(completed.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      data: { connectionId: CONNECTION_ID, completion: { status: "success" } },
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(completeCritical).toHaveBeenCalledOnce();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "active",
      connection_status: "active",
      last_check_status: "success",
    });
  });

  it("records a recovered completion after a lost COMMIT response", async () => {
    successfulPrivyFetch(CONNECTION_ID);
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw new Error("simulated lost COMMIT response");
    });
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "active",
      connection_status: "active",
      last_check_status: "success",
    });
    const audit = await db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM audit_logs
         WHERE action = 'check' AND resource_id = ?`
      )
      .bind(CONNECTION_ID)
      .first<{ count: number }>();
    expect(required(audit).count).toBe(1);
  });

  it("retains an unresolved intent and signals when Provider success cannot be persisted", async () => {
    successfulPrivyFetch(CONNECTION_ID);
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((callback) =>
      runTransaction(async (tx) => {
        await callback(tx);
        await tx.execute("SELECT 1 / 0");
      })
    );
    const logger = vi.spyOn(getLogger(), "warn");
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(409);
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "pending",
      connection_status: "checking",
      last_check_status: "running",
    });
    const audits = await db.queryMany<{ resource_id: string; audit_phase: string }>(
      `SELECT resource_id, metadata::jsonb ->> 'auditPhase' AS audit_phase
       FROM audit_logs WHERE organization_id = ?`,
      [ORGANIZATION_ID]
    );
    expect(audits).toHaveLength(1);
    const intent = required(audits[0]);
    expect(intent).toEqual({ resource_id: expect.any(String), audit_phase: "intent" });
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_credential_installation_audit_unresolved",
        auditIntentId: intent.resource_id,
        connectionId: CONNECTION_ID,
        providerCredentialId: CREDENTIAL_ID,
        reasonCode: "completion_outcome_unknown",
      }),
      expect.any(String)
    );
  });

  it("does not close a rejected-credential attempt after an uncertain COMMIT response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(privyJson({ error: "invalid credentials" }, 401))
    );
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw internalError();
    });
    const logger = vi.spyOn(getLogger(), "warn");
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(500);
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "failed_validation",
      connection_status: "failed",
      last_check_status: "failed",
    });
    expect(
      await db.queryMany(
        `SELECT metadata::jsonb AS metadata FROM audit_logs WHERE organization_id = ?`,
        [ORGANIZATION_ID]
      )
    ).toMatchObject([{ metadata: { auditPhase: "intent" } }]);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_credential_installation_audit_unresolved",
        connectionId: CONNECTION_ID,
        reasonCode: "completion_outcome_unknown",
      }),
      expect.any(String)
    );
  });

  it("performs no Provider I/O when the completion audit intent cannot be persisted", async () => {
    vi.spyOn(AuditService.prototype, "beginCritical").mockRejectedValue(internalError());
    const providerFetch = successfulPrivyFetch(CONNECTION_ID);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(500);
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "pending",
      connection_status: "pending",
      last_check_status: null,
      provider_account_fingerprint: null,
    });
  });

  it("returns retry_unknown without terminally changing the installation", async () => {
    const providerFetch = vi.fn().mockImplementation(() => privyJson({ error: "temporary" }, 503));
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "pending" },
        connectionId: CONNECTION_ID,
        completion: {
          status: "retry_unknown",
          attemptedAt: expect.any(String),
          code: "provider_response_unknown",
        },
      },
    });
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "pending",
      connection_status: "pending",
      provider_account_fingerprint: null,
      last_check_status: "retry_unknown",
      last_check_failure_code: "provider_response_unknown",
    });
    expect(
      (
        await installationRequest(app, token, "complete", {
          connectionId: CONNECTION_ID,
          projectId: PROJECT_ID,
        })
      ).status
    ).toBe(200);
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(
      await getDb(env).queryMany(
        `SELECT status, metadata::jsonb AS metadata FROM audit_logs
       WHERE action = 'check' AND resource_id = ?`,
        [CONNECTION_ID]
      )
    ).toMatchObject([
      { status: "failure", metadata: { completionStatus: "retry_unknown" } },
      { status: "failure", metadata: { completionStatus: "retry_unknown" } },
    ]);
  });

  it("audits the confirmed retry_unknown attempt when a later attempt succeeds before its reload", async () => {
    const db = getDb(env);
    const execute = db.execute.bind(db);
    const persisted = deferred<void>();
    const released = deferred<void>();
    vi.spyOn(db, "execute").mockImplementation(async (sql, params) => {
      const result = await execute(sql, params);
      if (sql.includes("last_check_status = 'retry_unknown'")) {
        persisted.resolve();
        await released.promise;
      }
      return result;
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(privyJson({ error: "temporary" }, 503)));
    const { app, token } = buildApp();

    const first = installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    await persisted.promise;
    try {
      successfulPrivyFetch(CONNECTION_ID);
      expect(
        (
          await installationRequest(app, token, "complete", {
            connectionId: CONNECTION_ID,
            projectId: PROJECT_ID,
          })
        ).status
      ).toBe(200);
    } finally {
      released.resolve();
    }
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.json()).toMatchObject({
      data: { completion: { status: "success" } },
    });
    const intents = await db.queryMany<{ resource_id: string }>(
      `SELECT resource_id FROM audit_logs WHERE organization_id = ?
       AND metadata::jsonb ->> 'auditPhase' = 'intent' ORDER BY ledger_sequence`,
      [ORGANIZATION_ID]
    );
    expect(intents).toHaveLength(2);
    const firstIntent = required(intents[0]);
    const secondIntent = required(intents[1]);
    expect(secondIntent.resource_id).not.toBe(firstIntent.resource_id);
    expect(
      await db.queryMany(
        `SELECT status, metadata::jsonb AS metadata FROM audit_logs
       WHERE resource_id = ? AND action = 'check' ORDER BY ledger_sequence`,
        [CONNECTION_ID]
      )
    ).toMatchObject([
      {
        status: "success",
        metadata: { auditIntentId: secondIntent.resource_id, completionStatus: "success" },
      },
      {
        status: "failure",
        metadata: {
          auditIntentId: firstIntent.resource_id,
          completionStatus: "retry_unknown",
          failureCode: "provider_response_unknown",
        },
      },
    ]);
  });

  it("stores invalid credentials as a redacted terminal failure and replays it while BYOK is out of channel", async () => {
    const warn = vi.spyOn(getLogger(), "warn");
    const providerFetch = vi
      .fn()
      .mockResolvedValue(privyJson({ error: "raw provider credential detail" }, 401));
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const failed = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(failed.status).toBe(200);
    const failedBody = await failed.json();
    expect(failedBody).toMatchObject({
      data: {
        providerCredential: { id: CREDENTIAL_ID, status: "failed_validation" },
        connectionId: CONNECTION_ID,
        completion: {
          status: "failed",
          attemptedAt: expect.any(String),
          code: "invalid_credentials",
        },
      },
    });
    expect(JSON.stringify(failedBody)).not.toContain("raw provider credential detail");
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "failed_validation",
      connection_status: "failed",
      provider_account_fingerprint: null,
      last_check_status: "failed",
      last_check_failure_code: "invalid_credentials",
    });

    custodyReleaseChannel.outOfChannelMode = "byok";
    providerFetch.mockClear();
    const replay = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      data: {
        providerCredential: { status: "failed_validation" },
        completion: {
          status: "failed",
          attemptedAt: completionSchema.parse(failedBody).data.completion.attemptedAt,
          code: "invalid_credentials",
        },
      },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter((call) => call[1] === INSTALLATION_COMPLETED_EVENT)).toEqual([
      [
        expect.objectContaining({
          event: INSTALLATION_COMPLETED_EVENT,
          cluster: CLUSTER_BY_SDP_ENVIRONMENT.sandbox,
          outcome: "failed",
          failure_code: "invalid_credentials",
        }),
        INSTALLATION_COMPLETED_EVENT,
      ],
    ]);
  });

  it("destroys a rejected GCP secret version only after terminal state is committed", async () => {
    const destroy = vi
      .spyOn(safeProxyCredentials, "destroyCredentialVersion")
      .mockImplementation(async () => {
        expect(await getState(CONNECTION_ID)).toMatchObject({
          credential_status: "failed_validation",
          connection_status: "failed",
          last_check_status: "failed",
        });
      });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(privyJson({ error: "invalid" }, 401)));
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(destroy.mock.calls).toEqual([[env, CREDENTIAL_REF]]);
  });

  it("rejects a current completion lease with a stable reason before Provider access", async () => {
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'checking', last_check_status = 'running', last_check_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(CONNECTION_ID)
      .run();
    const { app, token } = buildApp();
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "completion_in_progress" } },
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("admits one Provider sequence while an exact completion lease is current", async () => {
    const validationEntered = deferred<void>();
    const validationGate = deferred<void>();
    const providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET" && url.endsWith("/wallets")) {
        validationEntered.resolve();
        await validationGate.promise;
        return privyJson({ data: [] }, 200);
      }
      if (url === PRIVY_EXTERNAL_WALLET_URL) return privyJson({ error: "not found" }, 404);
      if (init?.method === "POST") return privyWalletResponse(PRIVY_EXTERNAL_ID);
      throw new Error(`Unexpected Privy request: ${url}`);
    });
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const firstPromise = installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    await validationEntered.promise;
    const second = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      error: { details: { reason: "completion_in_progress" } },
    });
    validationGate.resolve();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(providerFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("reclaims an expired lease with a strictly newer token", async () => {
    const expiredToken = "2000-01-01T00:00:00.000Z";
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'checking', last_check_status = 'running', last_check_at = ?
         WHERE id = ?`
      )
      .bind(expiredToken, CONNECTION_ID)
      .run();
    successfulPrivyFetch(CONNECTION_ID);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    const state = await getState(CONNECTION_ID);
    expect(state.last_check_status).toBe("success");
    expect(Date.parse(required(state.last_check_at))).toBeGreaterThan(Date.parse(expiredToken));
  });

  it("does not let a stale lease token overwrite a newer successful completion", async () => {
    const firstEntered = deferred<void>();
    const firstGate = deferred<void>();
    let validationCalls = 0;
    const providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET" && url.endsWith("/wallets")) {
        validationCalls += 1;
        if (validationCalls === 1) {
          firstEntered.resolve();
          await firstGate.promise;
          return privyJson({ data: [] }, 200);
        }
        return privyJson({ data: [] }, 200);
      }
      if (url === PRIVY_EXTERNAL_WALLET_URL) return privyJson({ error: "not found" }, 404);
      if (init?.method === "POST") return privyWalletResponse(PRIVY_EXTERNAL_ID);
      throw new Error(`Unexpected Privy request: ${url}`);
    });
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const stalePromise = installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    await firstEntered.promise;
    const staleToken = (await getState(CONNECTION_ID)).last_check_at;
    await getDb(env)
      .prepare("UPDATE custody_connections SET last_check_at = ? WHERE id = ?")
      .bind("2000-01-01T00:00:00.000Z", CONNECTION_ID)
      .run();

    const winner = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    expect(winner.status).toBe(200);
    firstGate.resolve();
    const stale = await stalePromise;

    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ data: { completion: { status: "success" } } });
    const state = await getState(CONNECTION_ID);
    expect(state.connection_status).toBe("active");
    expect(state.last_check_status).toBe("success");
    expect(state.last_check_at).not.toBe(staleToken);
    expect(
      await getDb(env).prepare("SELECT COUNT(*) AS count FROM custody_wallets").first()
    ).toEqual({ count: 1 });
    expect(
      await getDb(env).queryMany(
        `SELECT status, metadata::jsonb AS metadata FROM audit_logs WHERE action = 'check' AND resource_id = ?`,
        [CONNECTION_ID]
      )
    ).toMatchObject([
      { status: "success", metadata: { event: "provider_credential_installation_completed" } },
    ]);
    expect(
      await getDb(env).queryOne(
        `SELECT COUNT(*) AS count FROM audit_logs
       WHERE metadata::jsonb ->> 'event' = 'provider_credential_installation_completion_replayed'`
      )
    ).toEqual({ count: 1 });
  });

  it("returns the committed success when a stale completion later reports a conflict", async () => {
    const firstEntered = deferred<void>();
    const firstGate = deferred<void>();
    let createCalls = 0;
    const providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET" && url.endsWith("/wallets")) {
        return privyJson({ data: [] }, 200);
      }
      if (url === PRIVY_EXTERNAL_WALLET_URL) return privyJson({ error: "not found" }, 404);
      if (init?.method === "POST") {
        createCalls += 1;
        if (createCalls === 1) {
          // The stale completion's create answers late, with a wallet it must refuse.
          firstEntered.resolve();
          await firstGate.promise;
          return privyJson(
            {
              id: PRIVY_WALLET_ID,
              address: PRIVY_WALLET_ADDRESS,
              chain_type: "solana",
              external_id: PRIVY_EXTERNAL_ID,
              archived_at: Date.now(),
            },
            200
          );
        }
        return privyWalletResponse(PRIVY_EXTERNAL_ID);
      }
      throw new Error(`Unexpected Privy request: ${url}`);
    });
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const stalePromise = installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    await firstEntered.promise;
    await getDb(env)
      .prepare("UPDATE custody_connections SET last_check_at = ? WHERE id = ?")
      .bind("2000-01-01T00:00:00.000Z", CONNECTION_ID)
      .run();

    const winner = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    expect(winner.status).toBe(200);
    firstGate.resolve();
    const stale = await stalePromise;

    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ data: { completion: { status: "success" } } });
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "active",
      connection_status: "active",
      last_check_status: "success",
    });
  });

  it("fails a duplicate live Privy account in the same Project before wallet creation", async () => {
    await seedActiveFingerprintConnection({
      projectId: PROJECT_ID,
      credentialId: "pcred_existing_privy",
      connectionId: "cconn_existing_privy",
      fingerprint: PROVIDER_ACCOUNT_FINGERPRINT,
    });
    const providerFetch = vi.fn().mockResolvedValue(privyJson({ data: [] }, 200));
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        details: { reason: "provider_account_already_connected" },
      },
    });
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(providerFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "failed_validation",
      connection_status: "failed",
      provider_account_fingerprint: null,
      last_check_status: "failed",
      last_check_failure_code: "provider_account_already_connected",
    });
  });

  it("binds the Connection to the Privy app its credential row recorded, while another Project holds the same app", async () => {
    const otherProjectId = `${PROJECT_ID}_production`;
    await seedActiveFingerprintConnection({
      fingerprint: PROVIDER_ACCOUNT_FINGERPRINT,
      projectId: otherProjectId,
      credentialId: "pcred_existing_privy_other_project",
      connectionId: "cconn_existing_privy_other_project",
    });
    successfulPrivyFetch(CONNECTION_ID);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "complete", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { completion: { status: "success" } } });
    expect(await getState(CONNECTION_ID)).toMatchObject({
      connection_status: "active",
      provider_account_fingerprint: PROVIDER_ACCOUNT_FINGERPRINT,
    });
  });

  it("returns only the safe exact projection and treats an expired lease as retry_unknown", async () => {
    const { app, token } = buildApp();

    const pending = await getInstallation(app, token, {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(pending.status).toBe(200);
    const pendingBody = await pending.json();
    expect(pendingBody).toMatchObject({
      data: {
        connection: {
          id: CONNECTION_ID,
          provider: "privy",
          label: "Treasury Privy",
          status: "pending",
          completion: null,
          walletLabel: WALLET_LABEL,
          canComplete: true,
          canReplaceCredentials: false,
          canCancel: true,
        },
      },
    });
    const serialized = JSON.stringify(pendingBody);
    expect(serialized).not.toContain(CREDENTIAL_ID);
    expect(serialized).not.toContain("provider_account_fingerprint");
    expect(serialized).not.toContain("last_check_failure_code");

    const expiredToken = "2000-01-01T00:00:00.000Z";
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'checking', last_check_status = 'running', last_check_at = ?
         WHERE id = ?`
      )
      .bind(expiredToken, CONNECTION_ID)
      .run();
    const expired = await getInstallation(app, token, {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(expired.status).toBe(200);
    expect(await expired.json()).toMatchObject({
      data: {
        connection: {
          status: "checking",
          completion: { status: "retry_unknown", attemptedAt: expiredToken },
          canComplete: true,
          canReplaceCredentials: false,
          canCancel: true,
        },
      },
    });
  });

  it("does not enumerate Connections across Projects or before authentication", async () => {
    const otherProjectId = `${PROJECT_ID}_production`;
    const otherConnectionId = "cconn_provider_credential_installation_hidden";
    await seedPendingInstallation({
      walletLabel: WALLET_LABEL,
      projectId: otherProjectId,
      credentialId: "pcred_provider_credential_installation_hidden",
      connectionId: otherConnectionId,
    });
    const { app, token } = buildApp();

    const hidden = await getInstallation(app, token, {
      projectId: PROJECT_ID,
      connectionId: otherConnectionId,
    });
    const missing = await getInstallation(app, token, {
      projectId: PROJECT_ID,
      connectionId: "cconn_missing",
    });

    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(await missing.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

    const unauthenticatedExisting = await getInstallation(app, null, {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    const unauthenticatedMissing = await getInstallation(app, null, {
      projectId: PROJECT_ID,
      connectionId: "cconn_missing",
    });
    expect(unauthenticatedExisting.status).toBe(401);
    expect(unauthenticatedMissing.status).toBe(401);
  });

  it("cancels a pre-fingerprint installation while BYOK is out of channel without Provider I/O and is idempotent", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const [canceled, replay] = await Promise.all([
      installationRequest(app, token, "cancel", {
        connectionId: CONNECTION_ID,
        projectId: PROJECT_ID,
      }),
      installationRequest(app, token, "cancel", {
        connectionId: CONNECTION_ID,
        projectId: PROJECT_ID,
      }),
    ]);

    expect(canceled.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(await canceled.json()).toMatchObject({
      data: {
        connection: {
          id: CONNECTION_ID,
          status: "deactivated",
          canComplete: false,
          canReplaceCredentials: false,
          canCancel: false,
        },
      },
    });
    expect(await replay.json()).toMatchObject({
      data: { connection: { id: CONNECTION_ID, status: "deactivated" } },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "deactivated",
      connection_status: "deactivated",
      provider_account_fingerprint: null,
      deactivated_at: expect.any(String),
    });
  });

  it("keeps cancellation successful and replayable when its audit outcome cannot be persisted", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    const completeCritical = vi
      .spyOn(AuditService.prototype, "completeCritical")
      .mockResolvedValue(false);
    const { app, token } = buildApp();

    const canceled = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });
    const replay = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(canceled.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(completeCritical).toHaveBeenCalledOnce();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "deactivated",
      connection_status: "deactivated",
    });
  });

  it("keeps cancellation replayable after a lost COMMIT response", async () => {
    custodyReleaseChannel.outOfChannelMode = "byok";
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw new Error("simulated lost COMMIT response");
    });
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "deactivated",
      connection_status: "deactivated",
    });
    const audit = await db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM audit_logs
         WHERE action = 'deactivate' AND resource_id = ?`
      )
      .bind(CONNECTION_ID)
      .first<{ count: number }>();
    expect(required(audit).count).toBe(0);
  });

  it("blocks cancel during a current lease or after fingerprint reservation", async () => {
    const { app, token } = buildApp();
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'checking', last_check_status = 'running', last_check_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(CONNECTION_ID)
      .run();

    const currentLease = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(currentLease.status).toBe(409);
    expect(await currentLease.json()).toMatchObject({
      error: { details: { reason: "completion_in_progress" } },
    });

    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'pending', last_check_status = 'retry_unknown',
             last_check_at = sdp_iso_now(), provider_account_fingerprint = ?
         WHERE id = ?`
      )
      .bind(PROVIDER_ACCOUNT_FINGERPRINT, CONNECTION_ID)
      .run();
    const fingerprinted = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(fingerprinted.status).toBe(409);
    expect(await fingerprinted.json()).toMatchObject({
      error: { details: { reason: "installation_completion_required" } },
    });
    expect((await getState(CONNECTION_ID)).connection_status).toBe("pending");
  });

  it("allows cancel after a pre-fingerprint completion lease expires", async () => {
    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'checking', last_check_status = 'running',
             last_check_at = '2000-01-01T00:00:00.000Z'
         WHERE id = ?`
      )
      .bind(CONNECTION_ID)
      .run();
    const providerFetch = vi.fn();
    vi.stubGlobal("fetch", providerFetch);
    const { app, token } = buildApp();

    const response = await installationRequest(app, token, "cancel", {
      connectionId: CONNECTION_ID,
      projectId: PROJECT_ID,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: {
        connection: {
          id: CONNECTION_ID,
          status: "deactivated",
          completion: { status: "retry_unknown" },
        },
      },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(await getState(CONNECTION_ID)).toMatchObject({
      credential_status: "deactivated",
      connection_status: "deactivated",
      last_check_status: "retry_unknown",
    });
  });
});
