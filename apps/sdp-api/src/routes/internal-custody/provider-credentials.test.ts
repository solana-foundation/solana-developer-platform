import { PROVIDER_CREDENTIAL_STATUSES } from "@sdp/types/custody";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type DatabaseClient, getDb } from "@/db/client";
import { AppError, internalError } from "@/lib/errors";
import { mapErrorStatusCode } from "@/lib/response";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { rootLogger } from "@/runtime/logger";
import { AuditService } from "@/services/audit.service";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import * as custodySender from "@/services/custody/signing/custody-sender";
import { cleanupRetiredProviderCredentialSecrets } from "@/services/jobs/cleanup-provider-credential-secrets";
import { seedByokCustodyWallet, seedManagedCustodyWallet } from "@/test/helpers/custody";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { activateTestCustodyConnection } from "@/test/helpers/custody-connections";
import {
  providerStatus,
  type SentCustodyRequest,
  stubCustodyProvider,
} from "@/test/helpers/custody-provider";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { internalCustody } from "./index";

let clerkToken: string;
let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;
let privyChecks: SentCustodyRequest[];

const ORGANIZATION_ID = "org_test_provider_credential_submit";
const PROJECT_ID = "prj_provider_credential_submit";
const submissionSchema = z.object({
  data: z.looseObject({
    connectionId: z.string(),
    providerCredential: z.looseObject({ id: z.string() }),
  }),
});
const credentialFingerprintSchema = z.object({ credential_fingerprint: z.string() });
const VALID_BODY = {
  provider: "privy",
  fields: {
    credentialLabel: "  Treasury Privy  ",
    scope: "project",
    appId: "  privy-app-1234  ",
    appSecret: " exact secret ",
  },
} as const;

const SECRET_PREFIX = "projects/sdp-submission-test/secrets/sdp-provider-credentials-";
const credentialRowSchema = z.object({
  status: z.enum(PROVIDER_CREDENTIAL_STATUSES),
  last_failure_code: z.string().nullable(),
  secret_version_ref: z.string().nullable(),
});

function acceptPrivyChecks(): SentCustodyRequest[] {
  const sent: SentCustodyRequest[] = [];
  vi.spyOn(custodySender, "createCustodySender").mockImplementation(
    async (_env, access) => async (request) => {
      sent.push({ access, request });
      return { status: 200, body: { data: [] } };
    }
  );
  return sent;
}

async function credentialRow(idempotencyKey: string) {
  return credentialRowSchema.parse(
    await getDb(env).queryOne(
      `SELECT status, last_failure_code, secret_version_ref
       FROM provider_credentials WHERE idempotency_key = ?`,
      [idempotencyKey]
    )
  );
}

function lostWriteAnswer() {
  return new CredentialSecretStoreError(
    "Safe Proxy credential request failed before an answer",
    "UPSTREAM_ERROR"
  );
}

function buildApp() {
  const token = clerkToken;
  const app = new Hono<{ Bindings: Env }>();

  app.use("*", kvStoreMiddleware());
  app.use("*", async (c, next) => {
    c.set("requestId", "req_provider_credential_submit");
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

async function submit(
  app: Hono<{ Bindings: Env }>,
  token: string,
  options: {
    key?: string;
    projectId: string;
    body?: unknown;
  }
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Project-ID": options.projectId,
  };
  if (options.key !== undefined) {
    headers["Idempotency-Key"] = options.key;
  }

  return app.request(
    "/internal/dashboard/custody/provider-credentials",
    {
      method: "POST",
      headers,
      body: JSON.stringify(options.body),
    },
    env
  );
}

async function replace(
  app: Hono<{ Bindings: Env }>,
  token: string,
  connectionId: string,
  options: {
    key?: string;
    projectId: string;
    body?: unknown;
  }
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Project-ID": options.projectId,
  };
  if (options.key !== undefined) {
    headers["Idempotency-Key"] = options.key;
  }

  return app.request(
    `/internal/dashboard/custody/connections/${connectionId}/provider-credentials`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(options.body),
    },
    env
  );
}

async function getDomainCounts(): Promise<{
  credentials: number;
  connections: number;
  wallets: number;
}> {
  const counts = await getDb(env)
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM provider_credentials) AS credentials,
         (SELECT COUNT(*) FROM custody_connections) AS connections,
         (SELECT COUNT(*) FROM custody_wallets) AS wallets`
    )
    .first<{ credentials: number; connections: number; wallets: number }>();
  if (!counts) throw new Error("Domain count query returned no row");
  return counts;
}

type StoredConnection = {
  id: string;
  project_id: string;
  provider: string;
  provider_credential_id: string;
  request_delay_ms: number | null;
  status: string;
  setup_metadata: Record<string, unknown>;
  last_check_status: string | null;
  last_check_at: string | null;
  last_check_failure_code: string | null;
};

async function getConnectionForCredential(credentialId: string): Promise<StoredConnection> {
  const connection = await getDb(env)
    .prepare(
      `SELECT id, project_id, provider, provider_credential_id, request_delay_ms, status,
              setup_metadata, last_check_status, last_check_at, last_check_failure_code
       FROM custody_connections
       WHERE provider_credential_id = ?`
    )
    .bind(credentialId)
    .first<StoredConnection>();
  if (!connection) {
    throw new Error(`Connection not found for credential ${credentialId}`);
  }
  return connection;
}

type InitialSetupIds = {
  credentialId: string;
  connectionId: string;
};

type RejectedReplacementCase = {
  label: string;
  key: string;
  arrange: (db: DatabaseClient, ids: InitialSetupIds) => Promise<void>;
};

async function markInitialValidationFailed(
  db: DatabaseClient,
  { credentialId, connectionId }: InitialSetupIds
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE provider_credentials
         SET status = 'failed_validation',
             last_failed_at = sdp_iso_now(),
             last_failure_code = 'invalid_credentials'
         WHERE id = ?`
      )
      .bind(credentialId),
    db
      .prepare(
        `UPDATE custody_connections
         SET status = 'failed',
             last_check_status = 'failed',
             last_check_at = sdp_iso_now(),
             last_check_failure_code = 'invalid_credentials'
         WHERE id = ?`
      )
      .bind(connectionId),
  ]);
}

describe("POST /internal/dashboard/custody/provider-credentials", () => {
  const original = {
    deploymentMode: env.SDP_DEPLOYMENT_MODE,
    fingerprintPepper: env.CREDENTIAL_FINGERPRINT_PEPPER,
    gcpProjectId: env.GCP_SECRET_MANAGER_PROJECT_ID,
  };

  beforeEach(async () => {
    await seedTestDatabase(env);
    await clearKVStores(env);
    clerkToken = await seedCustodyAdmin(env, {
      organizationId: ORGANIZATION_ID,
      userId: "usr_test_provider_credential_submit",
      projectId: PROJECT_ID,
      tier: "individual",
    });
    env.SDP_DEPLOYMENT_MODE = "managed";
    env.GCP_SECRET_MANAGER_PROJECT_ID = "sdp-submission-test";
    env.CREDENTIAL_FINGERPRINT_PEPPER = "test-credential-fingerprint-pepper-for-unit-tests";
    safeProxy = stubSafeProxyCredentials();
    privyChecks = acceptPrivyChecks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.SDP_DEPLOYMENT_MODE = original.deploymentMode;
    env.CREDENTIAL_FINGERPRINT_PEPPER = original.fingerprintPepper;
    env.GCP_SECRET_MANAGER_PROJECT_ID = original.gcpProjectId;
    await clearKVStores(env);
  });

  it("pins first-wallet approval settings to the credential submission key", async () => {
    const { app, token } = buildApp();
    const options = {
      projectId: PROJECT_ID,
      key: "submit-approval",
      body: { ...VALID_BODY, signingMode: "approval_required", privyOwnerId: "quorum" },
    };
    const first = await submit(app, token, options);
    expect(first.status).toBe(201);
    const { data } = submissionSchema.parse(await first.json());
    expect(await getConnectionForCredential(data.providerCredential.id)).toMatchObject({
      setup_metadata: {
        pendingSigning: { signingMode: "approval_required", privyOwnerId: "quorum" },
      },
    });
    const changed = await submit(app, token, {
      ...options,
      body: { ...options.body, privyOwnerId: "different" },
    });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: "Idempotency key already used with different request payload",
      },
    });
    expect(safeProxy.writes).toHaveLength(1);
  });

  it("stores one pending credential and one pending project connection", async () => {
    const { app, token } = buildApp();
    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "submit-privy-credentials-1",
      body: { ...VALID_BODY, requestDelayMs: 175, walletLabel: "  Treasury Wallet  " },
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("Idempotency-Key")).toBe("submit-privy-credentials-1");
    const body = await response.json();
    expect(body).toEqual({
      data: {
        connectionId: expect.stringMatching(/^cconn_/),
        providerCredential: {
          id: expect.stringMatching(/^pcred_/),
          provider: "privy",
          label: "Treasury Privy",
          scope: "project",
          projectId: PROJECT_ID,
          status: "pending",
          createdAt: expect.any(String),
          displayMetadata: { appIdSuffix: "1234" },
        },
      },
      meta: {
        requestId: "req_provider_credential_submit",
        timestamp: expect.any(String),
      },
    });
    expect(JSON.stringify(body)).not.toContain("privy-app-1234");
    expect(JSON.stringify(body)).not.toContain("exact secret");
    const { data } = submissionSchema.parse(body);

    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 0,
    });
    const connection = await getConnectionForCredential(data.providerCredential.id);
    expect(connection).toMatchObject({
      id: data.connectionId,
      project_id: PROJECT_ID,
      provider: "privy",
      provider_credential_id: data.providerCredential.id,
      request_delay_ms: 175,
      status: "pending",
      setup_metadata: { pendingWalletLabel: "Treasury Wallet" },
    });
    expect(
      credentialFingerprintSchema.parse(
        await getDb(env).queryOne(
          "SELECT credential_fingerprint FROM provider_credentials WHERE id = ?",
          [data.providerCredential.id]
        )
      )
    ).toEqual({
      credential_fingerprint:
        "sha256:227b73d3e3e9e6717d2c6f6500f88386b11130922ae7320de715a6ca237f3296",
    });
    const written = `${SECRET_PREFIX}${data.providerCredential.id}/versions/1`;
    expect(safeProxy.writes).toEqual([
      { operation: "create", ref: written, appId: "privy-app-1234", appSecret: " exact secret " },
    ]);
    expect(privyChecks).toEqual([
      {
        access: { provider: "privy", credential: { mode: "byok", ref: written } },
        request: { method: "GET", path: "/wallets" },
      },
    ]);
    expect(await credentialRow("submit-privy-credentials-1")).toEqual({
      status: "pending",
      last_failure_code: null,
      secret_version_ref: written,
    });
  });

  it.each([
    [
      "rejects",
      401,
      "The provider rejected these credentials. Check the credential fields, then connect again.",
      "invalid_credentials",
    ],
    [
      "cannot confirm",
      503,
      "Privy did not confirm these credentials, so nothing was saved. Try again.",
      "provider_unconfirmed",
    ],
  ])(
    "abandons the credential and destroys its version when Privy %s it, and answers a same-key retry with 409",
    async (_case, privyStatus, message, reason) => {
      stubCustodyProvider(providerStatus(privyStatus));
      const { app, token } = buildApp();
      const key = `submission-refused-${reason}`;

      const response = await submit(app, token, { projectId: PROJECT_ID, key, body: VALID_BODY });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: { code: "BAD_REQUEST", message, details: { reason } },
        meta: { requestId: "req_provider_credential_submit" },
      });
      const [write] = safeProxy.writes;
      expect(safeProxy.writes).toHaveLength(1);
      expect(safeProxy.destroyed).toEqual([required(write).ref]);
      expect(await credentialRow(key)).toEqual({
        status: "deactivated",
        last_failure_code: "secret_creation_abandoned",
        secret_version_ref: required(write).ref,
      });
      expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 0, wallets: 0 });
      expect(
        await getDb(env).queryMany(
          `SELECT status, metadata::jsonb ->> 'reason' AS reason
           FROM audit_logs WHERE action = 'submit_failed'`
        )
      ).toEqual([{ status: "failure", reason: "provider_preflight_refused" }]);

      const retry = await submit(app, token, { projectId: PROJECT_ID, key, body: VALID_BODY });

      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        error: {
          code: "CONFLICT",
          message: "Credential creation was cancelled; start a new attempt",
        },
      });
      expect(safeProxy.writes).toHaveLength(1);
    }
  );

  it("abandons the credential and keeps its version for the scan when the Privy check cannot run", async () => {
    vi.spyOn(custodySender, "createCustodySender").mockRejectedValueOnce(
      new Error("Safe Proxy is unreachable")
    );
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "submission-check-failed",
      body: VALID_BODY,
    });

    expect(response.status).toBe(500);
    expect(safeProxy.destroyed).toEqual([]);
    expect(await credentialRow("submission-check-failed")).toEqual({
      status: "deactivated",
      last_failure_code: "secret_creation_abandoned",
      secret_version_ref: required(safeProxy.writes[0]).ref,
    });
    expect(
      await getDb(env).queryMany(
        `SELECT metadata::jsonb ->> 'reason' AS reason
         FROM audit_logs WHERE action = 'submit_failed'`
      )
    ).toEqual([{ reason: "provider_check_failed" }]);
  });

  it("keeps the failed Connection's credential when Privy rejects its replacement", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "replacement-preflight-v1",
      body: VALID_BODY,
    });
    const { data } = submissionSchema.parse(await first.json());
    await markInitialValidationFailed(getDb(env), {
      credentialId: data.providerCredential.id,
      connectionId: data.connectionId,
    });
    stubCustodyProvider(providerStatus(401));

    const response = await replace(app, token, data.connectionId, {
      projectId: PROJECT_ID,
      key: "replacement-preflight-v2",
      body: VALID_BODY,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "BAD_REQUEST",
        message:
          "The provider rejected these credentials. Check the credential fields, then connect again.",
        details: { reason: "invalid_credentials" },
      },
      meta: { requestId: "req_provider_credential_submit" },
    });
    expect(await getDomainCounts()).toEqual({ credentials: 2, connections: 1, wallets: 0 });
    expect(await getConnectionForCredential(data.providerCredential.id)).toMatchObject({
      id: data.connectionId,
      status: "failed",
    });
    const replacementRef = `${SECRET_PREFIX}${data.providerCredential.id}/versions/2`;
    expect(safeProxy.writes.map(({ operation, ref }) => [operation, ref])).toEqual([
      ["create", `${SECRET_PREFIX}${data.providerCredential.id}/versions/1`],
      ["add", replacementRef],
    ]);
    expect(safeProxy.destroyed).toEqual([replacementRef]);
  });

  it("refuses a user's sixth Privy credential check in a window without contacting Privy", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const checks = stubCustodyProvider(...Array.from({ length: 5 }, () => providerStatus(401)));
    const { app, token } = buildApp();
    for (const attempt of [1, 2, 3, 4, 5]) {
      const refused = await submit(app, token, {
        projectId: PROJECT_ID,
        key: `privy-check-quota-${attempt}`,
        body: VALID_BODY,
      });
      expect(refused.status).toBe(400);
    }

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "privy-check-quota-6",
      body: VALID_BODY,
    });

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: "RATE_LIMITED", message: expect.stringMatching(/^Rate limit exceeded/) },
      meta: { requestId: "req_provider_credential_submit" },
    });
    expect(checks).toHaveLength(5);
    expect(safeProxy.writes).toHaveLength(5);
  });

  it("answers an unknown replacement Connection with 404 before storing or checking a credential", async () => {
    stubCustodyProvider();
    const { app, token } = buildApp();

    const response = await replace(app, token, "cconn_unknown_replacement_target", {
      projectId: PROJECT_ID,
      key: "replacement-unknown-connection",
      body: VALID_BODY,
    });

    expect(response.status).toBe(404);
    expect(safeProxy.writes).toEqual([]);
    expect(await getDomainCounts()).toEqual({ credentials: 0, connections: 0, wallets: 0 });
  });

  it("keeps a committed submission replayable when its audit outcome cannot be persisted", async () => {
    const completeCritical = vi
      .spyOn(AuditService.prototype, "completeCritical")
      .mockResolvedValue(false);
    const { app, token } = buildApp();

    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "submission-audit-outcome-failure",
    });
    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "submission-audit-outcome-failure",
    });

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(
      submissionSchema.parse(await first.json()).data
    );
    expect(completeCritical).toHaveBeenCalledOnce();
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });

    const audits = await getDb(env)
      .prepare(
        `SELECT action, resource_type
         FROM audit_logs
         ORDER BY ledger_sequence`
      )
      .all<{ action: string; resource_type: string }>();
    expect(audits.results).toEqual([{ action: "maintenance", resource_type: "audit_ledger" }]);
  });

  it("does not write a secret when the submission audit intent cannot be persisted", async () => {
    vi.spyOn(AuditService.prototype, "beginCritical").mockRejectedValue(internalError());
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "submission-audit-intent-failure",
    });

    expect(response.status).toBe(500);
    expect(safeProxy.writes).toEqual([]);
    expect(await getDomainCounts()).toEqual({ credentials: 0, connections: 0, wallets: 0 });
  });

  it("requires an idempotency key after auth, project, and body validation", async () => {
    const { app, token } = buildApp();
    const response = await submit(app, token, { projectId: PROJECT_ID, body: VALID_BODY });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "BAD_REQUEST", message: "Idempotency-Key is required" },
      meta: { requestId: "req_provider_credential_submit" },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 0,
      connections: 0,
      wallets: 0,
    });
  });

  it("requires an accessible X-Project-ID before body handling", async () => {
    const { app, token } = buildApp();
    const response = await app.request(
      "/internal/dashboard/custody/provider-credentials",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "missing-project",
        },
        body: JSON.stringify(VALID_BODY),
      },
      env
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: "Project scope is required. Provide a x-project-id header.",
      },
    });
  });

  it.each([
    ["unknown provider", { ...VALID_BODY, provider: "turnkey" }],
    [
      "organization scope",
      { ...VALID_BODY, fields: { ...VALID_BODY.fields, scope: "organization" } },
    ],
    ["extra envelope field", { ...VALID_BODY, extra: true }],
    ["extra credential field", { ...VALID_BODY, fields: { ...VALID_BODY.fields, extra: true } }],
    [
      "walletLabel",
      {
        ...VALID_BODY,
        fields: { ...VALID_BODY.fields, walletLabel: "Must not be accepted" },
      },
    ],
    ["blank wallet label", { ...VALID_BODY, walletLabel: "   " }],
    ["long wallet label", { ...VALID_BODY, walletLabel: "x".repeat(101) }],
    ["negative request delay", { ...VALID_BODY, requestDelayMs: -1 }],
    ["fractional request delay", { ...VALID_BODY, requestDelayMs: 1.5 }],
    ["excessive request delay", { ...VALID_BODY, requestDelayMs: 3001 }],
    ["blank normalized app ID", { ...VALID_BODY, fields: { ...VALID_BODY.fields, appId: "   " } }],
    [
      "blank normalized label",
      {
        ...VALID_BODY,
        fields: { ...VALID_BODY.fields, credentialLabel: "   " },
      },
    ],
    ["empty opaque secret", { ...VALID_BODY, fields: { ...VALID_BODY.fields, appSecret: "" } }],
    [
      "4097-character app ID",
      { ...VALID_BODY, fields: { ...VALID_BODY.fields, appId: "a".repeat(4097) } },
    ],
    [
      "4097-character app secret",
      { ...VALID_BODY, fields: { ...VALID_BODY.fields, appSecret: "s".repeat(4097) } },
    ],
    ["missing credential fields", { provider: "privy" }],
  ])("rejects %s without persistence", async (_name, body) => {
    const { app, token } = buildApp();
    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "strict-contract-key",
      body,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "BAD_REQUEST", message: "Invalid request body" },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 0,
      connections: 0,
      wallets: 0,
    });
  });

  it("accepts credential fields at the 4096-character limit", async () => {
    const { app, token } = buildApp();
    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "submit-max-length-fields",
      body: {
        ...VALID_BODY,
        fields: { ...VALID_BODY.fields, appId: "a".repeat(4096), appSecret: "s".repeat(4096) },
      },
    });

    expect(response.status).toBe(201);
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });
  });

  it("replays the committed result before current gates", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "replay-before-gates",
    });
    expect(first.status).toBe(201);
    const firstBody = submissionSchema.parse(await first.json());

    await getDb(env)
      .prepare(
        `UPDATE organizations
         SET settings = ?
         WHERE id = ?`
      )
      .bind(
        JSON.stringify({
          providerOverrides: { custody: { privy: false } },
        }),
        ORGANIZATION_ID
      )
      .run();

    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "replay-before-gates",
    });
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(firstBody.data);

    const deniedNewIntent = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "new-intent-after-gates",
    });
    expect(deniedNewIntent.status).toBe(403);
    expect(await deniedNewIntent.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Privy is turned off for this organization.",
        details: { reason: "provider_not_entitled" },
      },
      meta: { requestId: "req_provider_credential_submit" },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 0,
    });

    const audits = await getDb(env)
      .prepare(
        `SELECT action, resource_id
         FROM audit_logs
         WHERE resource_type = 'provider_credential'
         ORDER BY created_at`
      )
      .all<{ action: string; resource_id: string | null }>();
    expect(audits.results).toEqual([
      {
        action: "submit",
        resource_id: firstBody.data.providerCredential.id,
      },
    ]);
  });

  it.each([
    [
      "credential secret",
      {
        ...VALID_BODY,
        fields: {
          ...VALID_BODY.fields,
          appSecret: "different secret",
        },
      },
    ],
    ["wallet label", { ...VALID_BODY, walletLabel: "Different wallet" }],
    ["request delay", { ...VALID_BODY, requestDelayMs: 250 }],
  ])("rejects same-key %s reuse before another secret write", async (_field, changedBody) => {
    const { app, token } = buildApp();
    expect(
      (
        await submit(app, token, {
          projectId: PROJECT_ID,
          body: VALID_BODY,
          key: "same-key-different-payload",
        })
      ).status
    ).toBe(201);

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "same-key-different-payload",
      body: changedBody,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: "Idempotency key already used with different request payload",
      },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 0,
    });
    const failureAudit = await getDb(env)
      .prepare(
        `SELECT resource_id
         FROM audit_logs
         WHERE resource_type = 'provider_credential'
           AND action = 'submit_failed'`
      )
      .first<{ resource_id: string | null }>();
    expect(required(failureAudit).resource_id).toBeNull();
  });

  it("replaces credentials only on the exact eligible failed connection", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "replacement-v1",
      body: { ...VALID_BODY, walletLabel: "First wallet" },
    });
    const firstBody = submissionSchema.parse(await first.json());
    const firstCredentialId = firstBody.data.providerCredential.id;
    const connectionId = firstBody.data.connectionId;
    await markInitialValidationFailed(getDb(env), {
      credentialId: firstCredentialId,
      connectionId,
    });

    const replacement = await replace(app, token, connectionId, {
      projectId: PROJECT_ID,
      key: "replacement-v2",
      body: {
        provider: "privy",
        walletLabel: "Corrected wallet",
        fields: {
          credentialLabel: "Corrected project credential",
          scope: "project",
          appId: "corrected-app-5678",
          appSecret: "corrected secret",
        },
      },
    });
    expect(replacement.status).toBe(201);
    const replacementBody = submissionSchema.parse(await replacement.json());
    expect(replacementBody.data.providerCredential).toMatchObject({
      scope: "project",
      projectId: PROJECT_ID,
    });
    expect(replacementBody.data.connectionId).toBe(connectionId);
    expect(
      await getConnectionForCredential(replacementBody.data.providerCredential.id)
    ).toMatchObject({
      id: connectionId,
      provider_credential_id: replacementBody.data.providerCredential.id,
      status: "pending",
      setup_metadata: { pendingWalletLabel: "Corrected wallet" },
      last_check_status: null,
      last_check_at: null,
      last_check_failure_code: null,
    });

    const credentials = await getDb(env)
      .prepare(
        `SELECT id, status, credential_version,
                rotated_from_provider_credential_id
         FROM provider_credentials
         ORDER BY credential_version`
      )
      .all<{
        id: string;
        status: string;
        credential_version: number;
        rotated_from_provider_credential_id: string | null;
      }>();
    expect(credentials.results).toEqual([
      {
        id: firstCredentialId,
        status: "failed_validation",
        credential_version: 1,
        rotated_from_provider_credential_id: null,
      },
      {
        id: replacementBody.data.providerCredential.id,
        status: "pending",
        credential_version: 2,
        rotated_from_provider_credential_id: firstCredentialId,
      },
    ]);
    expect(await getDomainCounts()).toEqual({
      credentials: 2,
      connections: 1,
      wallets: 0,
    });

    const oldReplay = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "replacement-v1",
      body: { ...VALID_BODY, walletLabel: "First wallet" },
    });
    expect(oldReplay.status).toBe(201);
    expect(await oldReplay.json()).toEqual({
      data: {
        connectionId,
        providerCredential: expect.objectContaining({
          id: firstCredentialId,
          status: "failed_validation",
        }),
      },
      meta: {
        requestId: "req_provider_credential_submit",
        timestamp: expect.any(String),
      },
    });
  });

  it("adds the replacement as a version of its predecessor's secret and keeps one scan owner", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "shared-submission-root",
    });
    expect(first.status).toBe(201);
    const original = submissionSchema.parse(await first.json());
    await markInitialValidationFailed(getDb(env), {
      credentialId: original.data.providerCredential.id,
      connectionId: original.data.connectionId,
    });
    const replaced = await replace(app, token, original.data.connectionId, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "shared-submission-child",
    });
    expect(replaced.status).toBe(201);
    const rows = await getDb(env).queryMany<{ secret_ref: string; owns_scan: boolean }>(
      "SELECT secret_ref, secret_next_scan_at IS NOT NULL AS owns_scan FROM provider_credentials ORDER BY credential_version"
    );
    expect(required(rows[1]).secret_ref).toBe(required(rows[0]).secret_ref);
    expect(rows.map((row) => row.owns_scan)).toEqual([true, false]);
    const secretRef = `${SECRET_PREFIX}${original.data.providerCredential.id}`;
    expect(safeProxy.writes.map(({ operation, ref }) => [operation, ref])).toEqual([
      ["create", `${secretRef}/versions/1`],
      ["add", `${secretRef}/versions/2`],
    ]);
  });

  it("finalizes its own replacement reservation on the same failed Connection", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-replacement-original",
    });
    expect(first.status).toBe(201);
    const original = submissionSchema.parse(await first.json());
    await markInitialValidationFailed(getDb(env), {
      credentialId: original.data.providerCredential.id,
      connectionId: original.data.connectionId,
    });
    const request = {
      key: "gcp-replacement-candidate",
      body: {
        ...VALID_BODY,
        fields: {
          ...VALID_BODY.fields,
          credentialLabel: "Replacement GCP",
          appSecret: "replacement secret",
        },
      },
    };
    const replacement = await replace(app, token, original.data.connectionId, {
      projectId: PROJECT_ID,
      ...request,
    });
    expect(replacement.status).toBe(201);
    const created = submissionSchema.parse(await replacement.json());
    expect(created.data.connectionId).toBe(original.data.connectionId);
    expect(created.data.providerCredential).toMatchObject({
      status: "pending",
      label: "Replacement GCP",
    });
    expect(created.data.providerCredential.id).not.toBe(original.data.providerCredential.id);
    expect(safeProxy.writes.map(({ operation }) => operation)).toEqual(["create", "add"]);
    expect(safeProxy.destroyed).toEqual([]);
    const replay = await replace(app, token, original.data.connectionId, {
      projectId: PROJECT_ID,
      ...request,
    });
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(created.data);
    const oldReplay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-replacement-original",
    });
    expect(oldReplay.status).toBe(201);
    expect((await oldReplay.json()).data).toEqual({
      connectionId: original.data.connectionId,
      providerCredential: { ...original.data.providerCredential, status: "failed_validation" },
    });
    expect(safeProxy.writes).toHaveLength(2);
    expect(await getDomainCounts()).toEqual({ credentials: 2, connections: 1, wallets: 0 });
  });

  it("does not reuse the credential version of an abandoned replacement", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "version-allocation-original",
    });
    expect(first.status).toBe(201);
    const original = submissionSchema.parse(await first.json()).data;
    await markInitialValidationFailed(getDb(env), {
      credentialId: original.providerCredential.id,
      connectionId: original.connectionId,
    });
    safeProxy.spies.add.mockRejectedValueOnce(lostWriteAnswer());
    expect(
      await replace(app, token, original.connectionId, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "version-allocation-abandoned",
      })
    ).toMatchObject({ status: 503 });
    const replacement = await replace(app, token, original.connectionId, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "version-allocation-next",
    });
    expect(replacement.status).toBe(201);
    expect(submissionSchema.parse(await replacement.json()).data.connectionId).toBe(
      original.connectionId
    );
    expect(
      await getDb(env).queryMany<{ credential_version: number }>(
        `SELECT credential_version FROM provider_credentials
         WHERE organization_id = ? ORDER BY credential_version`,
        [ORGANIZATION_ID]
      )
    ).toEqual([{ credential_version: 1 }, { credential_version: 2 }, { credential_version: 3 }]);
  });

  it("clears optional Connection settings when replacement omits them", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "replacement-clear-label-v1",
      body: { ...VALID_BODY, requestDelayMs: 225, walletLabel: "First wallet" },
    });
    const firstBody = submissionSchema.parse(await first.json());
    const firstCredentialId = firstBody.data.providerCredential.id;
    const connectionId = (await getConnectionForCredential(firstCredentialId)).id;
    await markInitialValidationFailed(getDb(env), {
      credentialId: firstCredentialId,
      connectionId,
    });

    const replacement = await replace(app, token, connectionId, {
      projectId: PROJECT_ID,
      key: "replacement-clear-label-v2",
      body: {
        ...VALID_BODY,
        fields: {
          ...VALID_BODY.fields,
          appId: "replacement-app-id",
          appSecret: "replacement secret",
        },
      },
    });
    expect(replacement.status).toBe(201);
    const replacementBody = submissionSchema.parse(await replacement.json());

    const connection = await getConnectionForCredential(replacementBody.data.providerCredential.id);
    expect(connection.id).toBe(connectionId);
    expect(connection.request_delay_ms).toBeNull();
    expect(connection.setup_metadata).toEqual({});
  });

  it("binds replacement idempotency to the exact Connection", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-idempotency-first",
    });
    const firstBody = submissionSchema.parse(await first.json());
    await markInitialValidationFailed(getDb(env), {
      credentialId: firstBody.data.providerCredential.id,
      connectionId: firstBody.data.connectionId,
    });

    const second = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-idempotency-second",
    });
    const secondBody = submissionSchema.parse(await second.json());
    await markInitialValidationFailed(getDb(env), {
      credentialId: secondBody.data.providerCredential.id,
      connectionId: secondBody.data.connectionId,
    });

    const replaced = await replace(app, token, firstBody.data.connectionId, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-idempotency-replacement",
    });
    expect(replaced.status).toBe(201);

    const wrongTargetReplay = await replace(app, token, secondBody.data.connectionId, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-idempotency-replacement",
    });
    expect(wrongTargetReplay.status).toBe(409);
    expect(await wrongTargetReplay.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: "Idempotency key already used with different request payload",
      },
    });
  });

  it("fails closed when exact replacement targets a non-replaceable Connection", async () => {
    const { app, token } = buildApp();
    const initial = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-non-replaceable-initial",
    });
    const initialBody = submissionSchema.parse(await initial.json());

    const response = await replace(app, token, initialBody.data.connectionId, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "exact-non-replaceable-attempt",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "CONFLICT",
        message: "Custody Connection cannot accept replacement credentials",
      },
    });
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });
  });

  it.each([
    {
      label: "a pending connection",
      key: "pending",
      arrange: () => Promise.resolve(),
    },
    {
      label: "a checking connection",
      key: "checking",
      arrange: async (db, { connectionId }) => {
        await db
          .prepare(
            `UPDATE custody_connections
             SET status = 'checking',
                 last_check_status = 'running',
                 last_check_at = sdp_iso_now()
             WHERE id = ?`
          )
          .bind(connectionId)
          .run();
      },
    },
  ] satisfies RejectedReplacementCase[])(
    "rejects a new credential when the project already has $label",
    async ({ key, arrange }) => {
      const { app, token } = buildApp();
      const initial = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: `blocked-${key}-initial`,
      });
      expect(initial.status).toBe(201);
      const initialBody = submissionSchema.parse(await initial.json());
      const db = getDb(env);
      const initialConnection = await getConnectionForCredential(
        initialBody.data.providerCredential.id
      );
      await arrange(db, {
        credentialId: initialBody.data.providerCredential.id,
        connectionId: initialConnection.id,
      });

      const readSafeSetupState = async () => {
        const [credentials, connections] = await Promise.all([
          db
            .prepare(
              `SELECT id, project_id, status, credential_version,
                      rotated_from_provider_credential_id, idempotency_key
               FROM provider_credentials
               ORDER BY id`
            )
            .all<Record<string, unknown>>(),
          db
            .prepare(
              `SELECT id, project_id, status, provider_credential_id, setup_metadata,
                      last_check_status, last_check_at, last_check_failure_code,
                      activated_at
               FROM custody_connections
               ORDER BY id`
            )
            .all<Record<string, unknown>>(),
        ]);
        return {
          credentials: credentials.results,
          connections: connections.results,
        };
      };

      const stateBefore = await readSafeSetupState();
      const countsBefore = await getDomainCounts();
      const writesBefore = safeProxy.writes.length;
      const newKey = `blocked-${key}-new`;

      const response = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: newKey,
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: {
          code: "CONFLICT",
          message: "A custody installation is already in progress for this project",
          details: { reason: "unfinished_installation_exists" },
        },
        meta: { requestId: "req_provider_credential_submit" },
      });
      expect(safeProxy.writes).toHaveLength(writesBefore);
      expect(await readSafeSetupState()).toEqual(stateBefore);
      expect(await getDomainCounts()).toEqual(countsBefore);
      const newIntentCount = await db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM provider_credentials
           WHERE idempotency_key = ?`
        )
        .bind(newKey)
        .first<{ count: number }>();
      expect(required(newIntentCount).count).toBe(0);
    }
  );

  it.each(["active", "failed"] as const)(
    "creates a fresh Connection beside %s history instead of implicitly replacing it",
    async (historyStatus) => {
      const { app, token } = buildApp();
      const initial = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: `history-${historyStatus}-initial`,
      });
      const initialBody = submissionSchema.parse(await initial.json());
      const ids = {
        credentialId: initialBody.data.providerCredential.id,
        connectionId: initialBody.data.connectionId,
      };
      if (historyStatus === "failed") {
        await markInitialValidationFailed(getDb(env), ids);
      } else {
        const historyWalletId = "cwlt_active_history";
        const db = getDb(env);
        await seedByokCustodyWallet(db, {
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          provider: "privy",
          custodyConnectionId: ids.connectionId,
          id: historyWalletId,
          walletId: "privy_active_history",
          publicKey: "active_history_public_key",
        });
        await db.execute(
          `UPDATE provider_credentials
           SET status = 'active', last_validated_at = sdp_iso_now()
           WHERE id = ?`,
          [ids.credentialId]
        );
        await activateTestCustodyConnection(db, {
          connectionId: ids.connectionId,
          custodyWalletId: historyWalletId,
          providerAccountFingerprint: "sha256:active-history",
        });
      }

      const fresh = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: `history-${historyStatus}-fresh`,
      });
      expect(fresh.status).toBe(201);
      const freshBody = submissionSchema.parse(await fresh.json());
      expect(freshBody.data.connectionId).not.toBe(ids.connectionId);
      expect(await getDomainCounts()).toEqual({
        credentials: 2,
        connections: 2,
        wallets: historyStatus === "active" ? 1 : 0,
      });
    }
  );

  it("reinstalls as a new root and preserves deactivated lineage replay", async () => {
    const { app, token } = buildApp();
    const first = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "deactivated-lineage-v1",
    });
    const firstBody = submissionSchema.parse(await first.json());
    const firstConnection = await getConnectionForCredential(firstBody.data.providerCredential.id);

    await getDb(env)
      .prepare(
        `UPDATE custody_connections
         SET status = 'deactivated',
             deactivated_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(firstConnection.id)
      .run();

    const reinstall = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "deactivated-lineage-reinstall",
    });
    expect(reinstall.status).toBe(201);
    const reinstallBody = submissionSchema.parse(await reinstall.json());
    const reinstallConnection = await getConnectionForCredential(
      reinstallBody.data.providerCredential.id
    );
    expect(reinstallBody.data.providerCredential.id).not.toBe(firstBody.data.providerCredential.id);
    expect(reinstallConnection.id).not.toBe(firstConnection.id);

    const roots = await getDb(env)
      .prepare(
        `SELECT id, credential_version, rotated_from_provider_credential_id
         FROM provider_credentials
         ORDER BY created_at, id`
      )
      .all<{
        id: string;
        credential_version: number;
        rotated_from_provider_credential_id: string | null;
      }>();
    expect(roots.results).toEqual([
      {
        id: firstBody.data.providerCredential.id,
        credential_version: 1,
        rotated_from_provider_credential_id: null,
      },
      {
        id: reinstallBody.data.providerCredential.id,
        credential_version: 1,
        rotated_from_provider_credential_id: null,
      },
    ]);

    const oldReplay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "deactivated-lineage-v1",
    });
    expect(oldReplay.status).toBe(201);
    expect(await oldReplay.json()).toEqual({
      data: {
        connectionId: firstConnection.id,
        providerCredential: expect.objectContaining({
          id: firstBody.data.providerCredential.id,
        }),
      },
      meta: {
        requestId: "req_provider_credential_submit",
        timestamp: expect.any(String),
      },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 2,
      connections: 2,
      wallets: 0,
    });
  });

  it("admits a pending BYOK Connection beside an active Managed Privy wallet in a Sandbox project", async () => {
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      provider: "privy",
      id: "cwal_active_exact_project",
      walletId: "managed-wallet",
      publicKey: "managed-public-key",
      label: "Managed wallet",
    });
    const db = getDb(env);
    const readManagedState = () =>
      db
        .prepare(
          `SELECT w.id AS custody_wallet_id, w.wallet_id, w.public_key,
                w.status AS wallet_status, w.custody_connection_id
         FROM custody_wallets w
         WHERE w.id = ?`
        )
        .bind("cwal_active_exact_project")
        .first();
    const managedBefore = await readManagedState();
    expect(managedBefore).toEqual({
      custody_wallet_id: "cwal_active_exact_project",
      wallet_id: "managed-wallet",
      public_key: "managed-public-key",
      wallet_status: "active",
      custody_connection_id: null,
    });
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      key: "managed-privy-coexistence",
      body: VALID_BODY,
    });

    expect(response.status).toBe(201);
    const responseBody = await response.json();
    expect(responseBody).toEqual({
      data: {
        connectionId: expect.stringMatching(/^cconn_/),
        providerCredential: {
          id: expect.stringMatching(/^pcred_/),
          provider: "privy",
          label: "Treasury Privy",
          scope: "project",
          projectId: PROJECT_ID,
          status: "pending",
          createdAt: expect.any(String),
          displayMetadata: { appIdSuffix: "1234" },
        },
      },
      meta: {
        requestId: "req_provider_credential_submit",
        timestamp: expect.any(String),
      },
    });
    const { data } = submissionSchema.parse(responseBody);
    expect(await getConnectionForCredential(data.providerCredential.id)).toMatchObject({
      id: data.connectionId,
      project_id: PROJECT_ID,
      provider: "privy",
      status: "pending",
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 1,
    });
    expect(await readManagedState()).toEqual(managedBefore);
  });

  it.each([
    ["missing", undefined],
    ["blank", "   "],
  ] as const)(
    "fails closed before secret storage when CREDENTIAL_FINGERPRINT_PEPPER is %s",
    async (_case, value) => {
      env.CREDENTIAL_FINGERPRINT_PEPPER = value;
      const { app, token } = buildApp();

      const response = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "missing-pepper",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        error: { code: "INTERNAL_ERROR" },
      });
      expect(safeProxy.writes).toEqual([]);
      expect(await getDomainCounts()).toEqual({
        credentials: 0,
        connections: 0,
        wallets: 0,
      });
    }
  );

  it("keeps an in-flight creation replayable without a second write", async () => {
    let started: () => void = () => undefined;
    let release: () => void = () => undefined;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const create = required(safeProxy.spies.create.getMockImplementation());
    safeProxy.spies.create.mockImplementationOnce(async (...args) => {
      started();
      await released;
      return create(...args);
    });
    const { app, token } = buildApp();
    const first = submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-in-flight",
    });
    try {
      await writing;
      const replay = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "gcp-in-flight",
      });
      expect(replay.status).toBe(503);
      expect(safeProxy.spies.create).toHaveBeenCalledOnce();
      const competing = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "gcp-in-flight-other",
      });
      expect(competing.status).toBe(409);
      expect(safeProxy.spies.create).toHaveBeenCalledOnce();
    } finally {
      release();
      await first;
    }
    const committed = await first;
    expect(committed.status).toBe(201);
    const committedBody = submissionSchema.parse(await committed.json());
    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-in-flight",
    });
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(committedBody.data);
    expect(safeProxy.writes).toHaveLength(1);
  });

  it("replays a successfully created credential after installation cancellation", async () => {
    const { app, token } = buildApp();
    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-success-then-cancel",
    });
    expect(response.status).toBe(201);
    const created = submissionSchema.parse(await response.json());
    const cancelled = await app.request(
      `/internal/dashboard/custody/connections/${created.data.connectionId}/cancel-installation`,
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
      env
    );
    expect(cancelled.status).toBe(200);
    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-success-then-cancel",
    });
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual({
      connectionId: created.data.connectionId,
      providerCredential: { ...created.data.providerCredential, status: "deactivated" },
    });
    expect(safeProxy.writes).toHaveLength(1);
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });
  });

  it("abandons the credential on a lost write answer with a safe 503 and an orphan alert", async () => {
    safeProxy.spies.create.mockRejectedValueOnce(lostWriteAnswer());
    const consoleError = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "upstream-secret-failure",
    });

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      error: {
        code: "PROVIDER_UNAVAILABLE",
        message: "Credential storage is temporarily unavailable",
      },
    });
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 0,
      wallets: 0,
    });
    const abandoned = await getDb(env)
      .prepare(
        `SELECT status, secret_ref, secret_version_ref, last_failure_code, secret_retention_expires_at
       FROM provider_credentials WHERE idempotency_key = ?`
      )
      .bind("upstream-secret-failure")
      .first();
    expect(abandoned).toEqual({
      status: "deactivated",
      secret_ref: expect.stringMatching(
        /^projects\/sdp-submission-test\/secrets\/sdp-provider-credentials-pcred_/
      ),
      secret_version_ref: null,
      last_failure_code: "secret_creation_abandoned",
      secret_retention_expires_at: expect.any(String),
    });
    expect(safeProxy.destroyed).toEqual([]);
    expect(privyChecks).toEqual([]);
    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "privy",
        requestId: "req_provider_credential_submit",
        reason: "secret_write_outcome_unknown",
      }),
      "provider_credential_orphan_risk"
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("exact secret");
    const criticalOutcomes = await getDb(env)
      .prepare(
        `SELECT status, metadata::jsonb ->> 'event' AS event
         FROM audit_logs
         WHERE metadata::jsonb ->> 'auditPhase' = 'outcome'`
      )
      .all<{ status: string; event: string }>();
    expect(criticalOutcomes.results).toEqual([
      { status: "failure", event: "provider_credential_submission_failed" },
    ]);

    expect(
      (
        await submit(app, token, {
          projectId: PROJECT_ID,
          body: VALID_BODY,
          key: "upstream-secret-failure",
        })
      ).status
    ).toBe(409);
    expect(safeProxy.spies.create).toHaveBeenCalledOnce();
    expect(
      (
        await submit(app, token, {
          projectId: PROJECT_ID,
          body: VALID_BODY,
          key: "upstream-secret-failure-new",
        })
      ).status
    ).toBe(201);
    expect(safeProxy.writes).toHaveLength(1);
  });

  it("does not write to Safe Proxy when the credential reservation rolls back", async () => {
    const db = getDb(env);
    await db.execute(`ALTER TABLE provider_credentials ADD CONSTRAINT sdp_test_reject_gcp_reservation
      CHECK (status <> 'creating')`);
    const { app, token } = buildApp();
    try {
      const response = await submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "gcp-reservation-rollback",
      });
      expect(response.status).toBe(500);
      expect(safeProxy.spies.create).not.toHaveBeenCalled();
    } finally {
      await db.execute(
        "ALTER TABLE provider_credentials DROP CONSTRAINT sdp_test_reject_gcp_reservation"
      );
    }
    expect(await getDomainCounts()).toEqual({
      credentials: 0,
      connections: 0,
      wallets: 0,
    });
  });

  it.each(["submission", "replacement"] as const)(
    "destroys the acknowledged version after $0 SQL finalization rolls back",
    async (operation) => {
      const db = getDb(env);
      const { app, token } = buildApp();
      let original: { connectionId: string; providerCredential: { id: string } } | undefined;
      if (operation === "replacement") {
        const response = await submit(app, token, {
          projectId: PROJECT_ID,
          body: VALID_BODY,
          key: "gcp-finalization-original",
        });
        expect(response.status).toBe(201);
        original = submissionSchema.parse(await response.json()).data;
        await markInitialValidationFailed(db, {
          credentialId: original.providerCredential.id,
          connectionId: original.connectionId,
        });
      }
      const writesBefore = safeProxy.writes.length;
      const originalRef = original ? required(safeProxy.writes.at(-1)).ref : null;
      const request = () =>
        original
          ? replace(app, token, original.connectionId, {
              projectId: PROJECT_ID,
              body: VALID_BODY,
              key: "gcp-finalization-rollback",
            })
          : submit(app, token, {
              projectId: PROJECT_ID,
              body: VALID_BODY,
              key: "gcp-finalization-rollback",
            });
      await db.execute(`ALTER TABLE custody_connections ADD CONSTRAINT sdp_test_reject_gcp_connection
      CHECK (status <> 'pending') NOT VALID`);
      try {
        const response = await request();
        expect(response.status).toBe(500);
        expect(safeProxy.writes).toHaveLength(writesBefore + 1);
        const written = required(safeProxy.writes.at(-1)).ref;
        expect(safeProxy.destroyed).toEqual([]);
        expect(await getDomainCounts()).toEqual({
          credentials: original ? 2 : 1,
          connections: original ? 1 : 0,
          wallets: 0,
        });
        if (original) {
          expect(
            await db.queryOne(
              "SELECT status, provider_credential_id FROM custody_connections WHERE id = ?",
              [original.connectionId]
            )
          ).toEqual({ status: "failed", provider_credential_id: original.providerCredential.id });
        }
        expect(
          await db
            .prepare(
              `SELECT status, secret_ref, secret_version_ref, last_failure_code, secret_retention_expires_at
         FROM provider_credentials WHERE idempotency_key = ?`
            )
            .bind("gcp-finalization-rollback")
            .first()
        ).toEqual({
          status: "deactivated",
          secret_ref: expect.stringMatching(
            /^projects\/sdp-submission-test\/secrets\/sdp-provider-credentials-pcred_/
          ),
          secret_version_ref: written,
          last_failure_code: "secret_creation_abandoned",
          secret_retention_expires_at: expect.any(String),
        });
        expect((await request()).status).toBe(409);
        expect(safeProxy.writes).toHaveLength(writesBefore + 1);
        await expect(cleanupRetiredProviderCredentialSecrets(env)).resolves.toMatchObject({
          cleaned: originalRef ? 2 : 1,
          failed: 0,
        });
        expect(safeProxy.destroyed).toEqual(originalRef ? [written, originalRef] : [written]);
      } finally {
        await db.execute(
          "ALTER TABLE custody_connections DROP CONSTRAINT sdp_test_reject_gcp_connection"
        );
      }
    }
  );

  it("reconciles a committed finalization after a lost COMMIT response without destroying", async () => {
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    let transactions = 0;
    vi.spyOn(db, "transaction").mockImplementation(async (callback) => {
      const result = await runTransaction(callback);
      transactions += 1;
      if (transactions === 2) throw new Error("simulated lost finalization COMMIT response");
      return result;
    });
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-commit-ambiguity",
    });

    expect(response.status).toBe(201);
    expect(safeProxy.writes).toHaveLength(1);
    expect(safeProxy.destroyed).toEqual([]);
    const committedBody = submissionSchema.parse(await response.json());
    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-commit-ambiguity",
    });
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(committedBody.data);
    expect(safeProxy.writes).toHaveLength(1);
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 0,
    });
    const auditCount = await getDb(env)
      .prepare(
        `SELECT COUNT(*) AS count
         FROM audit_logs
         WHERE resource_type = 'provider_credential'
           AND action = 'submit'`
      )
      .first<{ count: number }>();
    expect(required(auditCount).count).toBe(1);
  });

  it("does not write to Safe Proxy after an unknown reservation COMMIT and keeps the key in progress", async () => {
    const db = getDb(env);
    const runTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await runTransaction(callback);
      throw new Error("simulated lost reservation COMMIT response");
    });
    const { app, token } = buildApp();

    const response = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-reservation-unknown",
    });
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(safeProxy.spies.create).not.toHaveBeenCalled();
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 0, wallets: 0 });
    expect(
      await db
        .prepare(
          `SELECT status, secret_version_ref FROM provider_credentials WHERE idempotency_key = ?`
        )
        .bind("gcp-reservation-unknown")
        .first()
    ).toEqual({ status: "creating", secret_version_ref: null });
    const replay = await submit(app, token, {
      projectId: PROJECT_ID,
      body: VALID_BODY,
      key: "gcp-reservation-unknown",
    });
    expect(replay.status).toBe(503);
    expect(safeProxy.spies.create).not.toHaveBeenCalled();
    const outcome = await db
      .prepare(
        `SELECT COUNT(*) AS count FROM audit_logs WHERE metadata::jsonb ->> 'auditPhase' = 'outcome'`
      )
      .first<{ count: number }>();
    expect(required(outcome).count).toBe(0);
  });

  it("converges concurrent same-key submissions into one credential and one submitted event", async () => {
    const info = vi.spyOn(rootLogger, "info").mockImplementation(() => undefined);
    const { app, token } = buildApp();
    const key = "concurrent-same-key";
    const answers = await Promise.all([
      submit(app, token, { projectId: PROJECT_ID, key, body: VALID_BODY }),
      submit(app, token, { projectId: PROJECT_ID, key, body: VALID_BODY }),
    ]);
    const committed = required(answers.find((answer) => answer.status === 201));
    const replay = await submit(app, token, { projectId: PROJECT_ID, key, body: VALID_BODY });

    expect(answers.filter((answer) => ![201, 503].includes(answer.status))).toEqual([]);
    expect(replay.status).toBe(201);
    expect(submissionSchema.parse(await replay.json()).data).toEqual(
      submissionSchema.parse(await committed.json()).data
    );
    expect(safeProxy.writes).toHaveLength(1);
    expect(await getDomainCounts()).toEqual({
      credentials: 1,
      connections: 1,
      wallets: 0,
    });

    const auditCount = await getDb(env)
      .prepare(
        `SELECT COUNT(*) AS count
         FROM audit_logs
         WHERE resource_type = 'provider_credential'
           AND action = 'submit'`
      )
      .first<{ count: number }>();
    expect(required(auditCount).count).toBe(1);
    expect(
      info.mock.calls.filter((call) => call[1] === "sdp_api_provider_credential_submitted")
    ).toEqual([
      [
        expect.objectContaining({
          event: "sdp_api_provider_credential_submitted",
          provider: "privy",
          cluster: CLUSTER_BY_SDP_ENVIRONMENT.sandbox,
          setup: "fresh",
          project_id: PROJECT_ID,
        }),
        "sdp_api_provider_credential_submitted",
      ],
    ]);
  });

  it("writes only the winning secret when concurrent fresh installations race", async () => {
    const { app, token } = buildApp();

    const responses = await Promise.all([
      submit(app, token, { projectId: PROJECT_ID, body: VALID_BODY, key: "concurrent-fresh-left" }),
      submit(app, token, {
        projectId: PROJECT_ID,
        body: VALID_BODY,
        key: "concurrent-fresh-right",
      }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const conflictResponse = responses.find((response) => response.status === 409);
    expect(await required(conflictResponse).json()).toMatchObject({
      error: {
        code: "CONFLICT",
        details: { reason: "unfinished_installation_exists" },
      },
    });
    expect(safeProxy.writes).toHaveLength(1);
    expect(safeProxy.destroyed).toEqual([]);
    expect(await getDomainCounts()).toEqual({ credentials: 1, connections: 1, wallets: 0 });
  });
});
