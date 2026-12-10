import type { FireblocksTransaction } from "@sdp/custody/providers/fireblocks/api";
import { fireblocksIdempotencyKey } from "@sdp/custody/providers/fireblocks/http";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { Action } from "@sdp/types/actions";
import {
  CUSTODY_PROPOSAL_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_PROVIDER_PHASES,
} from "@sdp/types/custody-proposals";
import { PAYMENT_TRANSFER_STATUSES } from "@sdp/types/payments";
import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "@/app";
import { type DatabaseExecutor, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { requestPendingProposalRecovery } from "@/db/repositories/proposal-recovery.repository";
import { createSystemPaymentsRepository } from "@/db/repositories/repository-factory";
import { verifyClerkJwt } from "@/lib/clerk-token";
import { AppError, serviceUnavailable } from "@/lib/errors";
import type { MoneyPrincipal } from "@/lib/money-principal";
import { createTenantScope } from "@/lib/tenant-scope";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import { internalCustody } from "@/routes/internal-custody";
import { rootLogger } from "@/runtime/logger";
import * as moneyPathEvents from "@/runtime/money-path-events";
import { ApiKeyService } from "@/services/api-key.service";
import { AuditService } from "@/services/audit.service";
import * as credentialSecretStore from "@/services/credential-secret-store";
import { systemProposalLedger } from "@/services/jobs/proposal-recovery-ledger";
import { reconcileFireblocksProposals } from "@/services/jobs/reconcile-fireblocks-proposals";
import { reconcilePendingProposals } from "@/services/jobs/reconcile-pending-proposals";
import { applyMembershipChange } from "@/services/organization-membership.service";
import { applyProposalEvent } from "@/services/payments/custody-proposal-ledger";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedProjectApiKey } from "@/test/helpers/api-keys";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { spyOnCustodyProposalRecovery } from "@/test/helpers/custody-runtime-targets";
import { deferred } from "@/test/helpers/deferred";
import { env } from "@/test/helpers/env";
import { reuseOneFireblocksCsrKey } from "@/test/helpers/fireblocks-csr";
import { expireIdempotencyKey } from "@/test/helpers/idempotency-records";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { applyProposalObservation } from "./fireblocks-transfer";

const ORGANIZATION_ID = "org_fireblocks_byok";
const USER_ID = "usr_fireblocks_byok";
const PROJECT_ID = "prj_fireblocks_byok";
const ADDRESS = TEST_SOLANA_ADDRESSES.wallet1;
const OTHER_ADDRESS = TEST_SOLANA_ADDRESSES.wallet2;
const fields = {
  apiKey: "tenant-fireblocks-key",
  signingKeyId: "",
  vaultAccountId: "0",
};
const body = {
  provider: "fireblocks",
  fields: { credentialLabel: "Fireblocks treasury", scope: "project", ...fields },
  walletLabel: "Treasury",
};
let token: string;
let app: Hono<{ Bindings: Env }>;
const testEnv: Env = {
  ...env,
  SDP_DEPLOYMENT_MODE: "local",
  CREDENTIAL_SECRET_STORE_BACKEND: "encrypted_db",
  CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
  FIREBLOCKS_API_KEY: "deployment-key-must-not-be-used",
  FIREBLOCKS_API_SECRET: "deployment-secret-must-not-be-used",
};

function request(
  path: string,
  payload?: unknown,
  projectId = PROJECT_ID,
  key = crypto.randomUUID()
) {
  return app.request(
    `/internal/dashboard/custody${path}`,
    {
      method: payload === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": projectId,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    },
    testEnv
  );
}

function providerResponse(address = ADDRESS) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ addresses: [{ address }] }));
}

async function connect(projectId = PROJECT_ID) {
  if (projectId !== PROJECT_ID)
    body.fields.signingKeyId = (await newRegistration(projectId)).signingKeyId;
  const submitted = await request("/provider-credentials", body, projectId);
  expect(submitted.status, await submitted.clone().text()).toBe(201);
  const { data } = await submitted.json();
  const completed = await request(
    `/connections/${data.connectionId}/complete-installation`,
    {},
    projectId
  );
  expect(completed.status).toBe(200);
  expect((await completed.json()).data.completion.status).toBe("success");
  return z
    .object({ connectionId: z.string(), providerCredential: z.object({ id: z.string() }) })
    .parse(data);
}

async function newRegistration(projectId = PROJECT_ID) {
  const response = await request("/fireblocks/csr", {}, projectId);
  expect(response.status, await response.clone().text()).toBe(201);
  const { data } = await response.json();
  return { ...fields, signingKeyId: data.csr.id };
}

beforeEach(async () => {
  reuseOneFireblocksCsrKey();
  testEnv.SDP_RELEASE_CHANNEL = "experimental";
  testEnv.CREDENTIAL_SECRET_STORE_BACKEND = "encrypted_db";
  await seedTestDatabase(env);
  await clearKVStores(env);
  const db = getDb(env);
  await db.execute(
    "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Fireblocks BYOK', 'fireblocks-byok', 'enterprise', 'active')",
    [ORGANIZATION_ID]
  );
  await db.execute(
    "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'fireblocks-byok@example.com', 1, 'active')",
    [USER_ID]
  );
  await db.execute(
    "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES ('mem_fireblocks_byok', ?, ?, 'admin', 'active')",
    [ORGANIZATION_ID, USER_ID]
  );
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [USER_ID],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  await db.execute(
    "UPDATE organizations SET settings = (settings::jsonb || ?::jsonb)::text WHERE id = ?",
    [JSON.stringify({ providerOverrides: { custody: { fireblocks: true } } }), ORGANIZATION_ID]
  );
  token = await signSeededClerkMember(testEnv, db, USER_ID, ORGANIZATION_ID);
  await verifyClerkJwt(token, testEnv);
  app = new Hono<{ Bindings: Env }>();
  app.use("*", kvStoreMiddleware());
  app.use("*", async (c, next) => {
    c.set("requestId", "req_fireblocks_byok");
    await next();
  });
  app.route("/internal/dashboard/custody", internalCustody);
  app.onError((error) => {
    if (error instanceof AppError)
      return Response.json(error.toResponse(), { status: error.statusCode });
    throw error;
  });
  fields.signingKeyId = (await newRegistration()).signingKeyId;
  body.fields.signingKeyId = fields.signingKeyId;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SIG =
  "4hXTCkRzt9WyecNzV1XPgCDfGAZzQKNxLXgynz5QDuWJ5NFkqjAvuA3P73N5MtZ7e8KQLD6tPBm53RsNkUqJZiy";
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
/** The custody policy refusal's safe message, shared with signing errors (HOO-2478). */
const FIREBLOCKS_POLICY_REFUSAL =
  "Fireblocks blocked signing due to a wallet policy. Review the policy in Fireblocks or adjust the request.";
const paymentApp = createApp({
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
});
/** The create body as sent, keeping any field SDP should not send so a test can see it. */
const createBodySchema = z.looseObject({
  operation: z.string(),
  externalTxId: z.string(),
  assetId: z.string(),
  source: z.looseObject({ type: z.string(), id: z.string() }),
  destination: z.looseObject({
    type: z.string(),
    oneTimeAddress: z.looseObject({ address: z.string() }),
  }),
  amount: z.string(),
  treatAsGrossAmount: z.boolean(),
  note: z.string(),
});
let walletId: string;
let createBody: z.infer<typeof createBodySchema>;
let providerStatus: string;
let lostResponse = false;
let readMissing = false;
let createStatus = 200;
const answerFieldSchema = z.json();
/** Fields a fake Fireblocks answer overrides, including values Fireblocks should never send. */
type FireblocksAnswerPatch = {
  [Field in keyof FireblocksTransaction | "note"]?: z.infer<typeof answerFieldSchema> | undefined;
};
let createResultPatch: FireblocksAnswerPatch = {};
let settlementPatch: FireblocksAnswerPatch = {};
let cancellationAccepted = true;
let cancellationCompletesTransfer = false;
let beforeCancellation: (() => Promise<void>) | null = null;
let beforeCreateResponse: (() => Promise<void>) | null = null;
async function ready(projectId = PROJECT_ID) {
  const mock = providerResponse();
  const connection = await connect(projectId);
  const wallet = await getDb(env).queryOne<{ id: string }>(
    "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
    [connection.connectionId]
  );
  if (!wallet) throw new Error("Expected imported wallet");
  walletId = wallet.id;
  providerStatus = "PENDING_AUTHORIZATION";
  lostResponse = false;
  readMissing = false;
  createStatus = 200;
  createResultPatch = {};
  settlementPatch = {};
  cancellationAccepted = true;
  cancellationCompletesTransfer = false;
  beforeCancellation = null;
  beforeCreateResponse = null;
  mock.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    expect(new Headers(init?.headers).get("X-API-Key")).toBe(fields.apiKey);
    if (path === "/v1/supported_assets")
      return Response.json([
        {
          id: "USDC_WRONG_CHAIN",
          type: "ERC20",
          nativeAsset: "ETH",
          issuerAddress: USDC,
          decimals: 6,
        },
        {
          id: "SOL_USDC_JKVK",
          type: "SOL_ASSET",
          nativeAsset: "SOL_TEST",
          issuerAddress: USDC,
          decimals: 6,
        },
      ]);
    if (path === "/v1/transactions" && init?.method === "POST") {
      createBody = createBodySchema.parse(JSON.parse(String(init.body)));
      // The create is keyed by the payment, so Fireblocks folds a repeated create into one.
      expect(new Headers(init.headers).get("Idempotency-Key")).toBe(
        await fireblocksIdempotencyKey(createBody.externalTxId)
      );
      if (beforeCreateResponse !== null) await beforeCreateResponse();
      if (lostResponse) throw new Error("Timeout after provider accepted payment");
      if (createStatus !== 200)
        return Response.json({ message: "secret must not be echoed" }, { status: createStatus });
      return Response.json({ id: "fb-proposal", status: providerStatus, ...createResultPatch });
    }
    if (path === "/v1/transactions/fb-proposal/cancel" && init?.method === "POST") {
      if (beforeCancellation !== null) await beforeCancellation();
      if (cancellationCompletesTransfer) providerStatus = "COMPLETED";
      return Response.json({ success: cancellationAccepted });
    }
    if (path.startsWith("/v1/transactions/external_tx_id/") && init?.method === "GET") {
      if (readMissing) return Response.json({}, { status: 404 });
      return Response.json({
        id: "fb-proposal",
        externalTxId: createBody.externalTxId,
        operation: "TRANSFER",
        assetId: createBody.assetId,
        source: createBody.source,
        destinationAddress: createBody.destination.oneTimeAddress.address,
        amountInfo: {
          amount: createBody.amount,
          requestedAmount: createBody.amount,
          netAmount: createBody.amount,
        },
        status: providerStatus,
        subStatus: providerStatus === "BLOCKED" ? "BLOCKED_BY_POLICY" : undefined,
        txHash: providerStatus === "COMPLETED" ? SIG : undefined,
        ...settlementPatch,
      });
    }
    throw new Error(`Unexpected provider request ${init?.method} ${path}`);
  });
  mock.mockClear();
  return mock;
}
async function send(
  key = "fireblocks-test",
  patch: Record<string, unknown> = {},
  projectId = PROJECT_ID
) {
  return paymentApp.request(
    "/v1/payments/transfers/execute",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": projectId,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        sourceCustodyWalletId: walletId,
        destination: OTHER_ADDRESS,
        token: "SOL",
        amount: "0.01",
        ...patch,
      }),
    },
    testEnv
  );
}
async function refresh(id: string) {
  await getDb(env).execute(
    "UPDATE custody_proposals SET last_polled_at = NULL WHERE payment_transfer_id = ?",
    [id]
  );
  const response = await paymentApp.request(
    `/v1/payments/transfers/${id}`,
    { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
    testEnv
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()).data.transfer;
}

/** The row's open audit intent and the outcomes appended for it, oldest first. */
async function transferAudit(transferId: string) {
  const db = getDb(env);
  const row = required(
    await db.queryOne<{ audit_intent_id: string | null }>(
      "SELECT audit_intent_id FROM payment_transfers WHERE id = ?",
      [transferId]
    )
  );
  const outcomes = await db.queryMany<{
    status: string;
    metadata: string | Record<string, unknown>;
  }>(
    `SELECT status, metadata FROM audit_logs
      WHERE action = 'transfer' AND resource_type = 'payment_transfer' AND resource_id = ?
        AND metadata::jsonb->>'auditPhase' = 'outcome'
      ORDER BY ledger_sequence`,
    [transferId]
  );
  return {
    openIntent: row.audit_intent_id !== null,
    outcomes: outcomes.map((outcome) => ({
      status: outcome.status,
      metadata:
        typeof outcome.metadata === "string" ? JSON.parse(outcome.metadata) : outcome.metadata,
    })),
  };
}

const refusedRow = z.object({
  id: z.string(),
  status: z.enum(PAYMENT_TRANSFER_STATUSES),
  error: z.string().nullable(),
});

/** The provider phase the payment's custody proposal records. */
async function proposalPhase(transferId: string) {
  return runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", async () => {
    const proposal = await systemProposalLedger(testEnv).proposals.getForTransfer({
      transferId,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
    });
    return required(proposal).state.providerPhase;
  });
}

describe("native Fireblocks BYOK payment routes", () => {
  it.each(["status read", "revocation wake"] as const)(
    "lets create claim a young payment after an overlapping %s",
    async (trigger) => {
      const mock = await ready();
      const db = getDb(env);
      const paused = deferred<string>();
      const resume = deferred<void>();
      const original = AuditService.prototype.beginCriticalWithin;
      vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockImplementationOnce(
        async function (this: AuditService, ...args) {
          const audit = await original.apply(this, args);
          const row = await db.queryOne<{ id: string }>(
            "SELECT id FROM payment_transfers WHERE organization_id = ?",
            [ORGANIZATION_ID]
          );
          if (row === null) throw new Error("Expected a payment before the submission claim");
          paused.resolve(row.id);
          await resume.promise;
          return audit;
        }
      );
      const creating = send(`fireblocks-create-overlap-${trigger}`);
      const id = await paused.promise;
      try {
        readMissing = true;
        if (trigger === "status read") {
          expect(await refresh(id)).toMatchObject({ status: "processing" });
        } else {
          await db.transaction((tx) =>
            requestPendingProposalRecovery(tx, {
              organizationId: ORGANIZATION_ID,
              projectId: PROJECT_ID,
              principal: { kind: "member", userId: USER_ID },
              now: new Date().toISOString(),
            })
          );
          expect(await recoverPendingProposal(id)).toMatchObject({ status: "processing" });
        }
        expect(await proposalPhase(id)).toBe("unsent");
        expect(
          mock.mock.calls.filter(([url]) => String(url).includes("/transactions/external_tx_id/"))
        ).toHaveLength(0);
      } finally {
        readMissing = false;
        resume.resolve();
        const response = await creating;
        expect(response.status, await response.clone().text()).toBe(200);
        expect((await response.json()).data.transfer).toMatchObject({ status: "processing" });
      }
      expect(await proposalPhase(id)).toBe("pending");
      expect(
        mock.mock.calls.filter(
          ([url, init]) => String(url).endsWith("/v1/transactions") && init?.method === "POST"
        )
      ).toHaveLength(1);
    }
  );

  it.each([undefined, SIG])(
    "keeps a COMPLETED create response pending until a verified detail read (hash: %s)",
    async (txHash) => {
      const mock = await ready();
      providerStatus = "COMPLETED";
      createResultPatch = { txHash };
      const response = await send();
      expect(response.status).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(transfer).toMatchObject({ status: "processing", signature: null });
      expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );

  it.each([undefined, null])(
    "keeps COMPLETED details without a signature recoverable (hash: %s)",
    async (txHash) => {
      const mock = await ready();
      const response = await send();
      const transfer = (await response.json()).data.transfer;
      providerStatus = "COMPLETED";
      settlementPatch = { txHash };
      expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
      // A later detailed response still has to pass settlement checks before confirmation.
      settlementPatch = { destinationAddress: ADDRESS };
      expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
      settlementPatch = {};
      expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );

  it("reports provider outages as failed cron reads while preserving the pending transfer", async () => {
    const mock = await ready();
    const response = await send();
    expect(response.status).toBe(200);
    const transfer = (await response.json()).data.transfer;
    mock.mockClear().mockRejectedValue(new Error("Provider unavailable"));
    const log = vi.spyOn(moneyPathEvents, "logEvent");
    await expect(
      runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        reconcileFireblocksProposals(testEnv)
      )
    ).rejects.toThrow("Fireblocks proposal reconciliation failed");
    expect(log).toHaveBeenLastCalledWith(
      "error",
      expect.objectContaining({
        event: "sdp_api_fireblocks_reconciliation_tick",
        failed: 1,
        polled: 0,
        pending: 1,
      })
    );
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(
      await getDb(env).queryOne(
        `SELECT pt.status, cp.last_polled_at AS last_poll
           FROM payment_transfers pt JOIN custody_proposals cp ON cp.payment_transfer_id = pt.id
          WHERE pt.id = ?`,
        [transfer.id]
      )
    ).toMatchObject({ status: "processing", last_poll: expect.any(String) });
  });

  it("blocks new payments in stable but still reconciles a payment submitted in experimental", async () => {
    const mock = await ready();
    const response = await send();
    expect(response.status).toBe(200);
    const transfer = (await response.json()).data.transfer;
    testEnv.SDP_RELEASE_CHANNEL = "stable";
    mock.mockClear();
    const refused = await send("stable-new");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("custody_provider_not_in_release_channel");
    expect(mock).not.toHaveBeenCalled();
    providerStatus = "COMPLETED";
    expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
    expect(mock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it.each([
    { change: "deactivated", recovery: "dashboard" },
    { change: "deactivated", recovery: "cron" },
    { change: "failed check", recovery: "dashboard" },
    { change: "failed check", recovery: "cron" },
  ] as const)(
    "reconciles an accepted transfer through $recovery after a $change connection, but refuses new sends",
    async ({ change, recovery }) => {
      const mock = await ready();
      const response = await send();
      expect(response.status).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(transfer).toMatchObject({ status: "processing", signature: null });
      const db = getDb(env);
      const connection = await db.queryOne<{ id: string }>(
        "SELECT custody_connection_id AS id FROM custody_wallets WHERE id = ?",
        [walletId]
      );
      if (!connection) throw new Error("Expected Fireblocks connection");
      if (change === "deactivated") {
        // The real teardown first requires the connection's wallets to be inactive.
        await db.execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [walletId]);
        const deactivated = await request(`/connections/${connection.id}/deactivate`, {});
        expect(deactivated.status, await deactivated.clone().text()).toBe(200);
      } else {
        await db.execute(
          "UPDATE custody_connections SET status = 'failed', activated_at = NULL, last_check_status = 'failed' WHERE id = ?",
          [connection.id]
        );
      }
      mock.mockClear();
      expect((await send("after-connection-change")).status).toBe(409);
      expect(mock).not.toHaveBeenCalled();

      providerStatus = "COMPLETED";
      if (recovery === "cron") {
        await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
            reconcilePendingProposals(testEnv)
          )
        );
        expect(
          await db.queryOne<{ status: string; signature: string }>(
            "SELECT status, signature FROM payment_transfers WHERE id = ?",
            [transfer.id]
          )
        ).toMatchObject({ status: "confirmed", signature: SIG });
      } else {
        expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
      }
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock.mock.calls[0]?.[1]?.method).toBe("GET");
      // Settled intents never acquire recovery access or poll again.
      expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
      expect(mock).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    { connectionId: "another-connection" },
    { accountFingerprint: "another-account" },
    { vaultAccountId: "99" },
  ])("refuses recovery with a mismatched intent %j after a failed check", async (patch) => {
    const mock = await ready();
    const response = await send();
    expect(response.status).toBe(200);
    const transfer = (await response.json()).data.transfer;
    await getDb(env).execute(
      "UPDATE custody_connections SET status = 'failed', activated_at = NULL, last_check_status = 'failed' WHERE organization_id = ?",
      [ORGANIZATION_ID]
    );
    await getDb(env).execute(
      "UPDATE custody_proposals SET binding = binding || ?::jsonb WHERE payment_transfer_id = ?",
      [JSON.stringify(patch), transfer.id]
    );
    mock.mockClear();
    const secrets = vi.spyOn(credentialSecretStore, "createCredentialSecretStore");
    providerStatus = "COMPLETED";
    expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
    expect(secrets).not.toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([OTHER_ADDRESS, null])(
    "refuses recovery with a changed source address (%s)",
    async (source) => {
      const mock = await ready();
      const response = await send();
      expect(response.status).toBe(200);
      const transfer = (await response.json()).data.transfer;
      await getDb(env).execute("UPDATE payment_transfers SET source_address = ? WHERE id = ?", [
        source,
        transfer.id,
      ]);
      mock.mockClear();
      const secrets = vi.spyOn(credentialSecretStore, "createCredentialSecretStore");
      providerStatus = "COMPLETED";
      expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
      expect(secrets).not.toHaveBeenCalled();
      expect(mock).not.toHaveBeenCalled();
    }
  );

  it("does not read a revoked credential during recovery", async () => {
    const mock = await ready();
    const response = await send();
    expect(response.status).toBe(200);
    const transfer = (await response.json()).data.transfer;
    await getDb(env).execute(
      "UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE organization_id = ?",
      [ORGANIZATION_ID]
    );
    mock.mockClear();
    const secrets = vi.spyOn(credentialSecretStore, "createCredentialSecretStore");
    providerStatus = "COMPLETED";
    expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
    expect(secrets).not.toHaveBeenCalled();
    expect(mock).not.toHaveBeenCalled();
  });

  it("does not confirm mismatched or incomplete settlement details or resubmit the payment", async () => {
    const mock = await ready();
    const response = await send();
    const transfer = (await response.json()).data.transfer;
    providerStatus = "COMPLETED";
    const unsettled: FireblocksAnswerPatch[] = [
      { destinationAddress: ADDRESS },
      { destinationAddress: "" },
      { destinationAddress: null },
      { amountInfo: null },
      { amountInfo: { amount: "0.02", netAmount: "0.02" } },
      { amountInfo: { amount: "0.01", netAmount: "0.009" } },
      { amountInfo: { amount: "0.01", netAmount: "0.01", requestedAmount: "1" } },
      { source: { type: "VAULT_ACCOUNT", id: "99" } },
      { externalTxId: "another-payment" },
      { assetId: "SOL" },
    ];
    for (const patch of unsettled) {
      settlementPatch = patch;
      expect(await refresh(transfer.id)).toMatchObject({ status: "processing", signature: null });
    }
    settlementPatch = { amountInfo: { amount: "0.010000000", netAmount: "0.010000000" } };
    expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it.each<[string, FireblocksAnswerPatch, number | null]>([
    ["in lamports", { feeCurrency: "SOL_TEST", feeInfo: { networkFee: "0.000005" } }, 5000],
    ["as none when Fireblocks reports none", {}, null],
  ])("records the network fee on settlement %s", async (_case, patch, recorded) => {
    await ready();
    const transfer = (await (await send()).json()).data.transfer;
    expect(transfer).toMatchObject({ status: "processing", fee: null });
    providerStatus = "COMPLETED";
    settlementPatch = patch;
    expect(await refresh(transfer.id)).toMatchObject({
      status: "confirmed",
      signature: SIG,
      fee: recorded,
    });
  });
  it("submits TRANSFER with tenant credentials, records pending approval and replays without another POST", async () => {
    const mock = await ready();
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(200);
    const first = await response.json();
    const transfer = first.data.transfer;
    expect(transfer).toMatchObject({
      status: "processing",
      signature: null,
      fireblocks: { transactionId: "fb-proposal", status: "PENDING_AUTHORIZATION" },
    });
    expect(createBody).toEqual({
      operation: "TRANSFER",
      assetId: "SOL_TEST",
      externalTxId: transfer.id,
      source: { type: "VAULT_ACCOUNT", id: "0" },
      destination: { type: "ONE_TIME_ADDRESS", oneTimeAddress: { address: OTHER_ADDRESS } },
      amount: "0.01",
      treatAsGrossAmount: false,
      note: `SDP ${transfer.id}`,
    });
    expect(mock).toHaveBeenCalledTimes(1);
    const replay = await send();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(first);
    expect(mock).toHaveBeenCalledTimes(1);
    providerStatus = "COMPLETED";
    expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
    providerStatus = "PENDING_SIGNATURE";
    expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed", signature: SIG });
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it.each(["member", "api_key"] as const)(
    "records the initiating %s before the provider POST and keeps it on replay",
    async (kind) => {
      const mock = await ready();
      const db = getDb(env);
      const apiKeyId = "key_fireblocks_principal";
      const principal: MoneyPrincipal =
        kind === "member" ? { kind: "member", userId: USER_ID } : { kind: "api_key", apiKeyId };
      if (kind === "api_key") {
        const raw = `sk_test_${crypto.randomUUID().replaceAll("-", "")}`;
        await seedProjectApiKey(db, testEnv, {
          key: { id: apiKeyId, raw, prefix: raw.slice(0, 16) },
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          createdBy: USER_ID,
          grants: ["transfers.execute"],
        });
        token = raw;
      }
      let principalAtSubmission: MoneyPrincipal | null | undefined;
      const provider = mock.getMockImplementation();
      if (!provider) throw new Error("Expected Fireblocks provider mock");
      mock.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/v1/transactions") && init?.method === "POST") {
          const proposal = z
            .object({ externalTxId: z.string() })
            .parse(JSON.parse(String(init.body)));
          const row = await db.queryOne<{ initiated_by_principal: MoneyPrincipal | null }>(
            "SELECT initiated_by_principal FROM payment_transfers WHERE id = ?",
            [proposal.externalTxId]
          );
          principalAtSubmission = required(row).initiated_by_principal;
        }
        return provider(url, init);
      });
      const key = `fireblocks-principal-${kind}`;
      const response = await send(key);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(principalAtSubmission).toEqual(principal);
      const raw = await response.text();
      const transfer = z
        .object({ data: z.object({ transfer: z.object({ id: z.string() }) }) })
        .parse(JSON.parse(raw)).data.transfer;
      expect(raw).not.toContain('"initiated_by_principal"');
      expect(raw).not.toContain('"initiatedByPrincipal"');

      await expireIdempotencyKey(key);
      const replay = await send(key);
      expect(replay.status, await replay.clone().text()).toBe(200);
      const replayRaw = await replay.text();
      expect(JSON.parse(replayRaw).data.transfer.id).toBe(transfer.id);
      expect(replayRaw).not.toContain('"initiated_by_principal"');
      expect(replayRaw).not.toContain('"initiatedByPrincipal"');
      const row = await db.queryOne<{ initiated_by_principal: MoneyPrincipal | null }>(
        "SELECT initiated_by_principal FROM payment_transfers WHERE id = ?",
        [transfer.id]
      );
      expect(row?.initiated_by_principal).toEqual(principal);
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );

  it.each(["initiatedByPrincipal", "initiated_by_principal"])(
    "rejects a caller-supplied %s before creating a transfer",
    async (field) => {
      const mock = await ready();
      const response = await send("fireblocks-spoofed-principal", {
        [field]: { kind: "api_key", apiKeyId: "another-principal" },
      });
      expect(response.status).toBe(400);
      expect(mock).not.toHaveBeenCalled();
      const row = await getDb(env).queryOne<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM payment_transfers WHERE organization_id = ?",
        [ORGANIZATION_ID]
      );
      expect(row?.count).toBe(0);
    }
  );

  it("keeps the original principal private and unchanged when another principal reads the transfer", async () => {
    const mock = await ready();
    const response = await send("fireblocks-principal-viewer");
    expect(response.status, await response.clone().text()).toBe(200);
    const id = (await response.json()).data.transfer.id;
    const db = getDb(env);
    const raw = `sk_test_${crypto.randomUUID().replaceAll("-", "")}`;
    await seedProjectApiKey(db, testEnv, {
      key: { id: "key_fireblocks_viewer", raw, prefix: raw.slice(0, 16) },
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      createdBy: USER_ID,
      grants: ["transfers.read"],
    });
    token = raw;
    const detail = await refresh(id);
    expect(detail.id).toBe(id);
    expect(detail).not.toHaveProperty("initiated_by_principal");
    expect(detail).not.toHaveProperty("initiatedByPrincipal");
    const listed = await paymentApp.request(
      `/v1/payments/transfers?custodyWalletId=${walletId}`,
      { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
      testEnv
    );
    expect(listed.status, await listed.clone().text()).toBe(200);
    const listRaw = await listed.text();
    expect(JSON.parse(listRaw).data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id })])
    );
    expect(listRaw).not.toContain('"initiated_by_principal"');
    expect(listRaw).not.toContain('"initiatedByPrincipal"');
    const row = await db.queryOne<{ initiated_by_principal: MoneyPrincipal | null }>(
      "SELECT initiated_by_principal FROM payment_transfers WHERE id = ?",
      [id]
    );
    expect(row?.initiated_by_principal).toEqual({ kind: "member", userId: USER_ID });
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("maps USDC by exact mint and network and rejects unsupported assets and precision", async () => {
    const mock = await ready();
    const response = await send("usdc", { token: USDC, amount: "0.123456" });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(createBody.assetId).toBe("SOL_USDC_JKVK");
    expect(createBody.amount).toBe("0.123456");
    const callsBeforeRejection = mock.mock.calls.length;
    const unsupported = await send("unsupported", { token: ADDRESS });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json()).error.message).toBe(
      "Fireblocks payments currently support SOL and USDC only"
    );
    expect((await send("too-precise", { token: USDC, amount: "0.0000001" })).status).toBe(400);
    expect(mock).toHaveBeenCalledTimes(callsBeforeRejection);
  });
  it("recovers an accepted payment after a lost response without resubmitting", async () => {
    const mock = await ready();
    lostResponse = true;
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    expect(transfer).toMatchObject({
      status: "processing",
      signature: null,
      fireblocks: { transactionId: null },
    });
    expect((await send()).status).toBe(200);
    readMissing = true;
    expect(await refresh(transfer.id)).toMatchObject({
      status: "processing",
      fireblocks: { transactionId: null },
    });
    readMissing = false;
    expect(await refresh(transfer.id)).toMatchObject({
      status: "processing",
      fireblocks: { transactionId: "fb-proposal" },
    });
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it("persists policy substatus and does not treat human approval as a five-minute timeout", async () => {
    await ready();
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    await getDb(env).execute("UPDATE payment_transfers SET updated_at = ? WHERE id = ?", [
      new Date(Date.now() - 3600000).toISOString(),
      transfer.id,
    ]);
    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
        reconcilePendingProposals(testEnv)
      )
    );
    expect(
      (
        await createSystemPaymentsRepository(testEnv).getTransferById({
          transferId: transfer.id,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
        })
      )?.status
    ).toBe("processing");
    providerStatus = "BLOCKED";
    expect(await refresh(transfer.id)).toMatchObject({
      status: "failed",
      signature: null,
      error: FIREBLOCKS_POLICY_REFUSAL,
      fireblocks: { status: "BLOCKED", subStatus: "BLOCKED_BY_POLICY" },
    });
  });
  it.each([
    ["BLOCKED", "CUSTODY_POLICY_REFUSED", 422, FIREBLOCKS_POLICY_REFUSAL],
    [
      "REJECTED",
      "TRANSACTION_FAILED",
      400,
      "Fireblocks REJECTED. Review this transaction in Fireblocks.",
    ],
  ])(
    "records a %s refresh as %s and answers it again once the key expires",
    async (status, code, httpStatus, error) => {
      const mock = await ready();
      const key = `fireblocks-refresh-${status}`;
      const response = await send(key);
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      providerStatus = status;
      expect(await refresh(transfer.id)).toMatchObject({ status: "failed", error });
      await expireIdempotencyKey(key);

      const replay = await send(key);
      expect(replay.status).toBe(httpStatus);
      const replayError = (await replay.json()).error;
      expect(replayError).toMatchObject({ code, message: expect.stringContaining(error) });
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );
  it("answers an immediate policy block as CUSTODY_POLICY_REFUSED and replays it without another POST", async () => {
    const mock = await ready();
    providerStatus = "BLOCKED";
    createResultPatch = { subStatus: "BLOCKED_BY_POLICY", note: "private provider text" };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send();
      expect(response.status).toBe(422);
      const raw = await response.text();
      expect(JSON.parse(raw).error).toEqual({
        code: "CUSTODY_POLICY_REFUSED",
        message: FIREBLOCKS_POLICY_REFUSAL,
      });
      expect(raw).not.toContain("private provider text");
    }
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it.each(["status read", "cron"] as const)(
    "keeps the audit intent open while approval is pending and closes it once on settlement (%s)",
    async (settledBy) => {
      await ready();
      const response = await send();
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(await transferAudit(transfer.id)).toMatchObject({ openIntent: true, outcomes: [] });
      // An observation that ends nothing leaves the intent for the settle.
      providerStatus = "PENDING_SIGNATURE";
      await refresh(transfer.id);
      expect(await transferAudit(transfer.id)).toMatchObject({ openIntent: true, outcomes: [] });

      providerStatus = settledBy === "cron" ? "REJECTED" : "COMPLETED";
      if (settledBy === "cron") {
        await getDb(env).execute(
          "UPDATE custody_proposals SET last_polled_at = NULL WHERE payment_transfer_id = ?",
          [transfer.id]
        );
        await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
          runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
            reconcilePendingProposals(testEnv)
          )
        );
      } else {
        expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed" });
      }
      const settled = await transferAudit(transfer.id);
      expect(settled.openIntent).toBe(false);
      expect(settled.outcomes).toHaveLength(1);
      expect(settled.outcomes[0]).toMatchObject(
        settledBy === "cron"
          ? {
              status: "failure",
              metadata: {
                auditPhase: "outcome",
                status: "failed",
                fireblocksStatus: "REJECTED",
                fireblocksTransactionId: "fb-proposal",
              },
            }
          : {
              status: "success",
              metadata: {
                auditPhase: "outcome",
                status: "confirmed",
                fireblocksStatus: "COMPLETED",
                fireblocksTransactionId: "fb-proposal",
                signature: SIG,
              },
            }
      );
      // Later reads append nothing.
      await refresh(transfer.id);
      expect((await transferAudit(transfer.id)).outcomes).toHaveLength(1);
    }
  );
  it("closes the audit intent once when Fireblocks blocks the proposal immediately", async () => {
    await ready();
    providerStatus = "BLOCKED";
    createResultPatch = { subStatus: "BLOCKED_BY_POLICY" };
    expect((await send()).status).toBe(422);
    const row = await getDb(env).queryOne<{ id: string }>(
      "SELECT id FROM payment_transfers WHERE organization_id = ?",
      [ORGANIZATION_ID]
    );
    if (!row) throw new Error("Expected blocked payment");
    const audit = await transferAudit(row.id);
    expect(audit.openIntent).toBe(false);
    expect(audit.outcomes).toEqual([
      expect.objectContaining({
        status: "failure",
        metadata: expect.objectContaining({ status: "failed", fireblocksStatus: "BLOCKED" }),
      }),
    ]);
  });
  it("rolls the submission claim back before any provider call", async () => {
    const mock = await ready();
    const original = AuditService.prototype.logWithin;
    let rolledBackClaim = false;
    vi.spyOn(AuditService.prototype, "logWithin").mockImplementation(async function (
      this: AuditService,
      c,
      work
    ) {
      return original.call(this, c, async (tx) => {
        const outcome = await work(tx);
        const proposal = z
          .object({ provider_phase: z.enum(CUSTODY_PROPOSAL_PROVIDER_PHASES) })
          .parse(
            await tx.queryOne(
              "SELECT provider_phase FROM custody_proposals WHERE organization_id = ?",
              [ORGANIZATION_ID]
            )
          );
        if (proposal.provider_phase === "submitting") {
          rolledBackClaim = true;
          throw new Error("submission transaction failed");
        }
        return outcome;
      });
    });
    expect((await send()).status).toBe(500);
    expect(rolledBackClaim).toBe(true);
    const row = z
      .object({ id: z.string(), status: z.enum(PAYMENT_TRANSFER_STATUSES) })
      .parse(
        await getDb(env).queryOne(
          "SELECT id, status FROM payment_transfers WHERE organization_id = ?",
          [ORGANIZATION_ID]
        )
      );
    // The payment and its unsent proposal remain for observation-only orphan recovery.
    expect(row.status).toBe("processing");
    expect(await proposalPhase(row.id)).toBe("unsent");
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
  it("fails the payment and its proposal when audit admission fails, leaving recovery nothing to claim", async () => {
    const mock = await ready();
    vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockRejectedValueOnce(
      new Error("audit ledger unavailable")
    );
    expect((await send()).status).toBe(500);
    const db = getDb(env);
    const row = z
      .object({
        id: z.string(),
        status: z.enum(PAYMENT_TRANSFER_STATUSES),
        error: z.string().nullable(),
        code: z.string().nullable(),
      })
      .parse(
        await db.queryOne(
          `SELECT id, status, error, provider_data->'executionFailure'->>'code' AS code
             FROM payment_transfers WHERE organization_id = ?`,
          [ORGANIZATION_ID]
        )
      );
    expect(row).toMatchObject({
      status: "failed",
      error: "Audit ledger admission failed before execution",
      code: "INTERNAL_ERROR",
    });
    expect(await proposalPhase(row.id)).toBe("not_sent");
    // Past the creation grace and due now: an unsent proposal would be claimed here.
    const longAgo = "2000-01-01T00:00:00.000Z";
    await db.execute("UPDATE payment_transfers SET created_at = ?, updated_at = ? WHERE id = ?", [
      longAgo,
      longAgo,
      row.id,
    ]);
    await db.execute(
      "UPDATE custody_proposals SET next_check_at = ? WHERE payment_transfer_id = ?",
      [longAgo, row.id]
    );
    const claimed = await runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
      systemProposalLedger(testEnv).proposals.claimDue({
        environment: "sandbox",
        now: new Date().toISOString(),
        limit: 10,
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
      })
    );
    expect(claimed).toEqual([]);
    expect(
      mock.mock.calls.filter(([url]) => String(url).includes("/v1/transactions"))
    ).toHaveLength(0);
  });
  it("keeps the admission error and leaves the proposal unsent when the refusal cannot be audited either", async () => {
    await ready();
    const refusal = vi.spyOn(AuditService.prototype, "logWithin");
    vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockImplementationOnce(async () => {
      refusal.mockRejectedValueOnce(new Error("audit append failed"));
      throw serviceUnavailable("Audit ledger unavailable");
    });
    const log = vi.spyOn(moneyPathEvents, "logEvent");
    const response = await send();
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    const row = z
      .object({ id: z.string(), status: z.enum(PAYMENT_TRANSFER_STATUSES), error: z.null() })
      .parse(
        await getDb(env).queryOne(
          "SELECT id, status, error FROM payment_transfers WHERE organization_id = ?",
          [ORGANIZATION_ID]
        )
      );
    expect(row.status).toBe("processing");
    expect(await proposalPhase(row.id)).toBe("unsent");
    expect(log).toHaveBeenCalledWith(
      "warn",
      expect.objectContaining({
        event: "sdp_api_unaudited_transfer_refusal_failed",
        transfer_id: row.id,
      })
    );
  });
  it("rolls the settle back when the audit append fails, and a retry records exactly one outcome", async () => {
    await ready();
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    providerStatus = "COMPLETED";
    // Run the settle's real writes (transfer update, intent close), then fail inside the same
    // transaction, as an audit append failure would.
    const original = AuditService.prototype.logWithin;
    vi.spyOn(AuditService.prototype, "logWithin").mockImplementationOnce(async function (
      this: AuditService,
      c,
      work
    ) {
      return original.call(this, c, async (tx) => {
        await work(tx);
        throw new Error("audit append failed");
      });
    });
    await getDb(env).execute(
      "UPDATE custody_proposals SET last_polled_at = NULL WHERE payment_transfer_id = ?",
      [transfer.id]
    );
    const failed = await paymentApp.request(
      `/v1/payments/transfers/${transfer.id}`,
      { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
      testEnv
    );
    // The read degrades to the stored row rather than reporting an outcome it could not record.
    expect(failed.status, await failed.clone().text()).toBe(200);
    expect((await failed.json()).data.transfer).toMatchObject({ status: "processing" });
    const row = await getDb(env).queryOne<{ status: string }>(
      "SELECT status FROM payment_transfers WHERE id = ?",
      [transfer.id]
    );
    expect(row?.status).toBe("processing");
    expect(await transferAudit(transfer.id)).toMatchObject({ openIntent: true, outcomes: [] });

    expect(await refresh(transfer.id)).toMatchObject({ status: "confirmed" });
    const settled = await transferAudit(transfer.id);
    expect(settled.openIntent).toBe(false);
    expect(settled.outcomes).toEqual([
      expect.objectContaining({
        status: "success",
        metadata: expect.objectContaining({ status: "confirmed", fireblocksStatus: "COMPLETED" }),
      }),
    ]);
  });
  it("does not expose credentials and hides the transfer from another project", async () => {
    const mock = await ready();
    const response = await send();
    const raw = await response.text();
    expect(raw).not.toContain(fields.apiKey);
    expect(raw).not.toContain("PRIVATE KEY");
    const id = JSON.parse(raw).data.transfer.id;
    const other = await paymentApp.request(
      `/v1/payments/transfers/${id}`,
      { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": `${PROJECT_ID}_production` } },
      testEnv
    );
    expect(other.status).toBe(404);
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it.each([
    {
      httpStatus: 401,
      error:
        "Fireblocks refused this API user. Check the API user's permissions for this vault and transfer.",
    },
    {
      httpStatus: 403,
      error:
        "Fireblocks refused this API user. Check the API user's permissions for this vault and transfer.",
    },
    {
      httpStatus: 429,
      error: "Fireblocks is limiting requests for this workspace. Try the payment again shortly.",
    },
    {
      httpStatus: 400,
      error:
        "Fireblocks rejected this transfer request. Check the destination and the workspace's transfer policy.",
    },
    {
      httpStatus: 404,
      error:
        "Fireblocks rejected this transfer request. Check the destination and the workspace's transfer policy.",
    },
  ])(
    "fails the payment as never sent when Fireblocks refuses the create with HTTP $httpStatus",
    async ({ httpStatus, error }) => {
      const mock = await ready();
      createStatus = httpStatus;
      const key = `fireblocks-create-refused-${httpStatus}`;
      const response = await send(key);
      expect(response.status).toBe(400);
      const raw = await response.text();
      expect(JSON.parse(raw).error).toEqual({ code: "TRANSACTION_FAILED", message: error });
      const replay = await send(key);
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await replay.text()).toBe(raw);
      const row = refusedRow.parse(
        await getDb(env).queryOne(
          "SELECT id, status, error FROM payment_transfers WHERE organization_id = ?",
          [ORGANIZATION_ID]
        )
      );
      expect(row).toMatchObject({ status: "failed", error });
      expect(await proposalPhase(row.id)).toBe("not_sent");
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );
  it.each([
    {
      outcome: "no answer",
      arrange: () => {
        lostResponse = true;
      },
    },
    {
      outcome: "HTTP 408",
      arrange: () => {
        createStatus = 408;
      },
    },
    {
      outcome: "HTTP 409",
      arrange: () => {
        createStatus = 409;
      },
    },
    {
      outcome: "HTTP 503",
      arrange: () => {
        createStatus = 503;
      },
    },
    {
      outcome: "an unreadable answer",
      arrange: () => {
        createResultPatch = { status: null };
      },
    },
  ])(
    "keeps the payment processing after $outcome to the create and recovers it without a resend",
    async ({ arrange }) => {
      const mock = await ready();
      arrange();
      const response = await send();
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(transfer).toMatchObject({ status: "processing", signature: null, error: null });
      expect(await proposalPhase(transfer.id)).toBe("submitting");
      expect(await refresh(transfer.id)).toMatchObject({
        status: "processing",
        fireblocks: { transactionId: "fb-proposal", status: "PENDING_AUTHORIZATION" },
      });
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    }
  );
  it.each([
    { status: "REJECTED", error: "Fireblocks REJECTED. Review this transaction in Fireblocks." },
    {
      status: "BLOCKED",
      error:
        "Fireblocks BLOCKED. Check this transfer's approval and destination rules in Fireblocks.",
    },
  ])("fails the payment on an immediate $status result", async ({ status, error }) => {
    await ready();
    providerStatus = status;
    const response = await send();
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("TRANSACTION_FAILED");
    expect(
      await getDb(env).queryOne(
        "SELECT status, error FROM payment_transfers WHERE organization_id = ?",
        [ORGANIZATION_ID]
      )
    ).toEqual({ status: "failed", error });
  });
  it("records a definite create refusal even when an absence poll wins the version race", async () => {
    const mock = await ready();
    createStatus = 429;
    beforeCreateResponse = () =>
      runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", async () => {
        const ledger = systemProposalLedger(testEnv);
        const identity = {
          transferId: createBody.externalTxId,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
        };
        const row = await ledger.repo.getTransferById(identity);
        const proposal = await ledger.proposals.getForTransfer(identity);
        if (row === null || proposal === null) throw new Error("Missing claimed proposal");
        const observed = await applyProposalObservation(ledger, row, null, Date.now(), proposal);
        expect(observed.proposal.state.providerPhase).toBe("absent");
      });
    const response = await send("fireblocks-absence-before-refusal");
    expect(response.status).toBe(400);
    const row = await getDb(env).queryOne<{ status: string; phase: string }>(
      `SELECT pt.status, cp.provider_phase AS phase FROM payment_transfers pt
       JOIN custody_proposals cp ON cp.payment_transfer_id = pt.id WHERE pt.id = ?`,
      [createBody.externalTxId]
    );
    expect(row).toEqual({ status: "failed", phase: "not_sent" });
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it("fails an unacknowledged intent only after authenticated 404s separated by 24 hours", async () => {
    const mock = await ready();
    lostResponse = true;
    readMissing = true;
    const response = await send();
    const id = (await response.json()).data.transfer.id;
    expect(await refresh(id)).toMatchObject({ status: "processing" });
    await getDb(env).execute(
      "UPDATE custody_proposals SET first_missing_at = ? WHERE payment_transfer_id = ?",
      [new Date(Date.now() - 86_400_001).toISOString(), id]
    );
    expect(await refresh(id)).toMatchObject({
      status: "failed",
      error:
        "Fireblocks still has no transaction for this payment after 24 hours of recovery. Review the payment in Fireblocks before intentionally starting a new transfer.",
    });
    expect((await (await send()).json()).data.transfer.id).toBe(id);
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
  it("never fails an acknowledged transfer because a lookup returns 404", async () => {
    await ready();
    const response = await send();
    const id = (await response.json()).data.transfer.id;
    readMissing = true;
    await getDb(env).execute(
      "UPDATE custody_proposals SET first_missing_at = ? WHERE payment_transfer_id = ?",
      [new Date(Date.now() - 86_400_001).toISOString(), id]
    );
    expect(await refresh(id)).toMatchObject({ status: "processing" });
  });
  it("does not expire an intent acknowledged while the absence lookup is in flight", async () => {
    const mock = await ready();
    lostResponse = true;
    readMissing = true;
    const id = (await (await send()).json()).data.transfer.id;
    expect(await refresh(id)).toMatchObject({ status: "processing" });
    expect(await proposalPhase(id)).toBe("absent");
    await getDb(env).execute(
      "UPDATE custody_proposals SET first_missing_at = ? WHERE payment_transfer_id = ?",
      [new Date(Date.now() - 86_400_001).toISOString(), id]
    );
    mock.mockImplementationOnce(async () => {
      await runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", async () => {
        const ledger = systemProposalLedger(testEnv);
        const identity = { transferId: id, organizationId: ORGANIZATION_ID, projectId: PROJECT_ID };
        const acknowledged = await applyProposalObservation(
          ledger,
          required(await ledger.repo.getTransferById(identity)),
          {
            phase: "pending",
            providerId: "fb-proposal",
            providerStatus: "PENDING_AUTHORIZATION",
            providerSubStatus: null,
          },
          Date.now(),
          required(await ledger.proposals.getForTransfer(identity))
        );
        expect(acknowledged.written).toBe(true);
      });
      return Response.json({}, { status: 404 });
    });
    expect(await refresh(id)).toMatchObject({ status: "processing" });
    const row = await getDb(env).queryOne<{ provider_reference: string; error: string | null }>(
      "SELECT provider_reference, error FROM payment_transfers WHERE id = ?",
      [id]
    );
    expect(row).toEqual({ provider_reference: "fb-proposal", error: null });
    expect(await proposalPhase(id)).toBe("pending");
  });
  it("joins concurrent sends under one intent and throttles concurrent status reads", async () => {
    const mock = await ready();
    const responses = await Promise.all([send(), send()]);
    const successful = responses.find((response) => response.status === 200);
    if (!successful) throw new Error("Expected one concurrent request to succeed");
    for (const response of responses) {
      if (response.status === 409) {
        expect((await response.json()).error.code).toBe("IDEMPOTENCY_KEY_IN_FLIGHT");
      } else expect(response.status).toBe(200);
    }
    const replay = await send();
    expect(replay.status).toBe(200);
    const ids = [
      (await successful.json()).data.transfer.id,
      (await replay.json()).data.transfer.id,
    ];
    expect(ids[0]).toBe(ids[1]);
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    const read = () =>
      paymentApp.request(
        `/v1/payments/transfers/${ids[0]}`,
        { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT_ID } },
        testEnv
      );
    await Promise.all([read(), read(), read()]);
    expect(mock.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(1);
  });
  it.each([
    { projectId: `${PROJECT_ID}_production`, assetId: "SOL" },
    { projectId: PROJECT_ID, assetId: "SOL_TEST" },
  ] as const)("uses the project's $assetId", async ({ projectId, assetId }) => {
    const mock = await ready(projectId);
    const response = await send("project-network", {}, projectId);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(createBody.assetId).toBe(assetId);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("only polls Fireblocks intents in the cron's current environment", async () => {
    const projectId = `${PROJECT_ID}_production`;
    const mock = await ready(projectId);
    expect((await send("cron-production", {}, projectId)).status).toBe(200);
    mock.mockClear();
    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
        reconcilePendingProposals(testEnv)
      )
    );
    expect(mock).not.toHaveBeenCalled();
    await runInClusterScope({ projectId: null, environment: "production" }, () =>
      runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
        reconcilePendingProposals(testEnv)
      )
    );
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it.each(["suspended organization", "revoked key", "removed grant", "removed wallet"])(
    "refuses %s changed after route authorization, before the provider POST",
    async (change) => {
      const mock = await ready();
      const db = getDb(env);
      const raw = `sk_test_${crypto.randomUUID().replaceAll("-", "")}`;
      await seedProjectApiKey(db, testEnv, {
        key: { id: "key_fireblocks_send", raw, prefix: raw.slice(0, 16) },
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        createdBy: USER_ID,
        grants: ["transfers.execute"],
      });
      token = raw;
      const original = AuditService.prototype.beginCriticalWithin;
      vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockImplementation(async function (
        this: AuditService,
        ...args
      ) {
        const intent = await original.apply(this, args);
        if (change === "suspended organization")
          await db.execute("UPDATE organizations SET status = 'suspended' WHERE id = ?", [
            ORGANIZATION_ID,
          ]);
        else if (change === "revoked key")
          await db.execute("UPDATE api_keys SET status = 'revoked' WHERE id = ?", [
            "key_fireblocks_send",
          ]);
        else if (change === "removed grant")
          await db.execute(
            "UPDATE api_keys SET grants = ARRAY['transfers.read']::text[] WHERE id = ?",
            ["key_fireblocks_send"]
          );
        else
          await db.execute("UPDATE api_keys SET wallet_scope = 'selected' WHERE id = ?", [
            "key_fireblocks_send",
          ]);
        return intent;
      });
      const response = await send();
      expect(response.status, await response.clone().text()).toBe(403);
      expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
      const row = await db.queryOne<{ status: string }>(
        "SELECT status FROM payment_transfers WHERE organization_id = ?",
        [ORGANIZATION_ID]
      );
      expect(row?.status).toBe("failed");
    }
  );

  it.each([
    "inactive wallet",
    "deactivated connection",
    "failed health check",
    "retired credential",
    "changed connection intent",
    "changed account",
    "changed vault",
    "changed source",
  ] as const)("refuses %s changed during preparation without a provider POST", async (change) => {
    const mock = await ready();
    const db = getDb(env);
    const original = AuditService.prototype.beginCriticalWithin;
    vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockImplementation(async function (
      this: AuditService,
      ...args
    ) {
      const audit = await original.apply(this, args);
      switch (change) {
        case "inactive wallet":
          await db.execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
            walletId,
          ]);
          break;
        case "deactivated connection":
          await db.execute(
            "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE organization_id = ?",
            [ORGANIZATION_ID]
          );
          break;
        case "failed health check":
          await db.execute(
            "UPDATE custody_connections SET status = 'failed', activated_at = NULL, last_check_status = 'failed' WHERE organization_id = ?",
            [ORGANIZATION_ID]
          );
          break;
        case "retired credential":
          await db.execute(
            "UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE organization_id = ?",
            [ORGANIZATION_ID]
          );
          break;
        case "changed connection intent":
          await db.execute(
            `UPDATE custody_proposals SET binding = jsonb_set(binding,
             '{connectionId}', '"another-connection"'::jsonb) WHERE organization_id = ?`,
            [ORGANIZATION_ID]
          );
          break;
        case "changed account":
          await db.execute(
            "UPDATE custody_connections SET provider_account_fingerprint = 'another-account' WHERE organization_id = ?",
            [ORGANIZATION_ID]
          );
          break;
        case "changed vault":
          await db.execute("UPDATE custody_wallets SET wallet_id = 'fb_1' WHERE id = ?", [
            walletId,
          ]);
          break;
        case "changed source":
          await db.execute("UPDATE custody_wallets SET public_key = ? WHERE id = ?", [
            OTHER_ADDRESS,
            walletId,
          ]);
          break;
        default: {
          const exhaustive: never = change;
          throw new Error(`Unexpected custody change: ${exhaustive}`);
        }
      }
      return audit;
    });
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(409);
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    const row = await db.queryOne<{
      id: string;
      status: string;
      provider_reference: string | null;
    }>("SELECT id, status, provider_reference FROM payment_transfers WHERE organization_id = ?", [
      ORGANIZATION_ID,
    ]);
    expect(row).toMatchObject({ status: "failed", provider_reference: null });
    if (!row) throw new Error("Expected failed payment intent");
    mock.mockClear();
    expect(await refresh(row.id)).toMatchObject({ status: "failed" });
    await send();
    expect(mock).not.toHaveBeenCalled();
  });

  it("decides admission in the custody waist at proposal time, refusing a movement disabled after preparation", async () => {
    // PRO-2435 D2: the proposal goes through the same waist decision a signature does, so a
    // project movement control (HOO-2334) landing between preparation and the POST still holds.
    const mock = await ready();
    const db = getDb(env);
    const original = AuditService.prototype.beginCriticalWithin;
    vi.spyOn(AuditService.prototype, "beginCriticalWithin").mockImplementation(async function (
      this: AuditService,
      ...args
    ) {
      const audit = await original.apply(this, args);
      await db.execute(
        "UPDATE projects SET disabled_movements = ARRAY['payments.transfer']::text[] WHERE id = ?",
        [PROJECT_ID]
      );
      return audit;
    });
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(403);
    expect(mock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    const row = await db.queryOne<{
      status: string;
      provider_reference: string | null;
      code: string | null;
    }>(
      `SELECT status, provider_reference, provider_data->'executionFailure'->>'code' AS code
         FROM payment_transfers WHERE organization_id = ?`,
      [ORGANIZATION_ID]
    );
    expect(row).toMatchObject({ status: "failed", provider_reference: null, code: "FORBIDDEN" });
  });
});

async function recoverPendingProposal(id: string) {
  // Advance only the independent worker schedule; dashboard polling never does this.
  await getDb(env).execute(
    "UPDATE custody_proposals SET next_check_at = '2000-01-01T00:00:00.000Z' WHERE payment_transfer_id = ?",
    [id]
  );
  await runPendingProposalWorker();
  return recordedProposal(id);
}

async function runPendingProposalWorker() {
  await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
      reconcilePendingProposals(testEnv, { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID })
    )
  );
}

async function recordedProposal(id: string) {
  const row = await createSystemPaymentsRepository(testEnv).getTransferById({
    transferId: id,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
  });
  if (!row) throw new Error("Expected durable Fireblocks transfer");
  return row;
}

/** The proposal row the recovery worker decides on; the payment row only mirrors it. */
const proposalStateRow = z.object({
  provider_phase: z.enum(CUSTODY_PROPOSAL_PROVIDER_PHASES),
  authorization_state: z.enum(CUSTODY_PROPOSAL_AUTHORIZATION_STATES),
  refusal_reason: z.string().nullable(),
  cancel_attempt: z.number(),
  cancel_acknowledged_at: z.string().nullable(),
  alerted_at: z.string().nullable(),
});

async function proposalState(id: string): Promise<z.infer<typeof proposalStateRow>> {
  return proposalStateRow.parse(
    await getDb(env).queryOne(
      `SELECT provider_phase, authorization_state, refusal_reason, cancel_attempt,
              cancel_acknowledged_at, alerted_at
         FROM custody_proposals WHERE payment_transfer_id = ?`,
      [id]
    )
  );
}

async function useTransferApiKey(apiKeyId: string, grants: readonly Action[]) {
  const raw = `sk_test_${crypto.randomUUID().replaceAll("-", "")}`;
  await seedProjectApiKey(getDb(env), testEnv, {
    key: { id: apiKeyId, raw, prefix: raw.slice(0, 16) },
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    createdBy: USER_ID,
    grants,
  });
  token = raw;
}

describe("native Fireblocks pending proposal recovery (PRO-2435 D4)", () => {
  it.each(["running", "failed"] as const)(
    "retries a %s connection check without refusing or cancelling its pending payment",
    async (check) => {
      const mock = await ready();
      const response = await send(`fireblocks-recovery-check-${check}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      await getDb(env).execute(
        "UPDATE custody_connections SET status = ?, last_check_status = ?, activated_at = NULL WHERE organization_id = ?",
        [check === "running" ? "checking" : "failed", check, ORGANIZATION_ID]
      );
      const warn = vi.spyOn(rootLogger, "warn").mockImplementation(() => undefined);
      const pending = await recoverPendingProposal(transfer.id);
      expect(pending.status).toBe("processing");
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "pending",
        authorization_state: "authorized",
        cancel_attempt: 0,
      });
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "proposal_recovery_unavailable",
          environment: "sandbox",
          pending_age_seconds: expect.any(Number),
        }),
        "proposal_recovery_unavailable"
      );
      await getDb(env).execute(
        "UPDATE custody_connections SET status = 'active', last_check_status = 'success', activated_at = sdp_iso_now() WHERE organization_id = ?",
        [ORGANIZATION_ID]
      );
      providerStatus = "COMPLETED";
      const completed = await recoverPendingProposal(transfer.id);
      expect(completed).toMatchObject({ status: "confirmed", signature: SIG });
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "completed",
        authorization_state: "authorized",
      });
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
    }
  );

  it("retries a temporary release-channel restriction without cancelling a pending payment", async () => {
    const mock = await ready();
    const response = await send("fireblocks-recovery-channel");
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    testEnv.SDP_RELEASE_CHANNEL = "stable";
    const warn = vi.spyOn(rootLogger, "warn").mockImplementation(() => undefined);
    const pending = await recoverPendingProposal(transfer.id);
    expect(pending.status).toBe("processing");
    expect(await proposalState(transfer.id)).toMatchObject({
      authorization_state: "authorized",
      cancel_attempt: 0,
    });
    expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "proposal_recovery_unavailable",
        environment: "sandbox",
        pending_age_seconds: expect.any(Number),
      }),
      "proposal_recovery_unavailable"
    );
    testEnv.SDP_RELEASE_CHANNEL = "experimental";
    providerStatus = "COMPLETED";
    expect(await recoverPendingProposal(transfer.id)).toMatchObject({
      status: "confirmed",
      signature: SIG,
    });
  });

  it.each([
    {
      change: "key revocation",
      principal: { kind: "api_key", apiKeyId: "key_fireblocks_revoked_pending" },
      invalidate: () =>
        getDb(env).execute("UPDATE api_keys SET status = 'revoked' WHERE id = ?", [
          "key_fireblocks_revoked_pending",
        ]),
      reason: "principal_not_live",
      message: "The credential moving money is no longer active",
    },
    {
      change: "movement disabled",
      principal: { kind: "member", userId: USER_ID },
      invalidate: () =>
        getDb(env).execute(
          "UPDATE projects SET disabled_movements = ARRAY['payments.transfer']::text[] WHERE id = ?",
          [PROJECT_ID]
        ),
      reason: "movement_disabled",
      message: "This movement is disabled for the project",
    },
    {
      change: "initiating member downgraded to viewer",
      principal: { kind: "member", userId: USER_ID },
      invalidate: () =>
        getDb(env).execute(
          "UPDATE organization_members SET role = 'viewer' WHERE organization_id = ? AND user_id = ?",
          [ORGANIZATION_ID, USER_ID]
        ),
      reason: "action_not_held",
      message: "Missing action: transfers.execute",
    },
  ] as const)(
    "records $change after provider acceptance before cancellation, keeps acknowledgment pending, and closes only on CANCELLED",
    async ({ principal, invalidate, reason, message }) => {
      const mock = await ready();
      if (principal.kind === "api_key")
        await useTransferApiKey(principal.apiKeyId, ["transfers.execute"]);
      const response = await send("fireblocks-recovery-authority-change");
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(transfer).toMatchObject({ status: "processing", signature: null });
      expect((await recordedProposal(transfer.id)).initiated_by_principal).toEqual(principal);
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "pending",
        authorization_state: "authorized",
        refusal_reason: null,
        cancel_attempt: 0,
      });
      expect(
        mock.mock.calls.filter(
          ([url, init]) => String(url).endsWith("/v1/transactions") && init?.method === "POST"
        )
      ).toHaveLength(1);
      const refused = vi.spyOn(moneyPathEvents, "logEvent");
      await invalidate();
      let stagedBeforeCancellation:
        | {
            payment: Awaited<ReturnType<typeof recordedProposal>>["status"];
            proposal: z.infer<typeof proposalStateRow>;
            refusals: typeof refused.mock.calls;
          }
        | undefined;
      beforeCancellation = async () => {
        stagedBeforeCancellation = {
          payment: (await recordedProposal(transfer.id)).status,
          proposal: await proposalState(transfer.id),
          refusals: refused.mock.calls.filter(([, event]) => event.event === "sdp_money_refused"),
        };
      };
      const pending = await recoverPendingProposal(transfer.id);
      expect(stagedBeforeCancellation).toEqual({
        payment: "processing",
        proposal: {
          provider_phase: "pending",
          authorization_state: "cancel_requested",
          refusal_reason: reason,
          cancel_attempt: 1,
          cancel_acknowledged_at: null,
          alerted_at: null,
        },
        refusals: [
          [
            "warn",
            {
              event: "sdp_money_refused",
              surface: "signer",
              movement: "payments.transfer",
              module: "payments",
              subject_id: walletId,
              organization_id: ORGANIZATION_ID,
              project_id: PROJECT_ID,
              principal_kind: principal.kind,
              principal:
                principal.kind === "api_key"
                  ? `api_key:${principal.apiKeyId}`
                  : `member:${principal.userId}`,
              reason,
            },
          ],
        ],
      });
      expect(pending).toMatchObject({ status: "processing", signature: null });
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "pending",
        authorization_state: "cancel_acknowledged",
        refusal_reason: reason,
        cancel_attempt: 1,
        cancel_acknowledged_at: expect.any(String),
      });
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
      providerStatus = "CANCELLED";
      const cancelled = await recoverPendingProposal(transfer.id);
      expect(cancelled).toMatchObject({ status: "failed", signature: null, error: message });
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "cancelled",
        authorization_state: "cancel_acknowledged",
        refusal_reason: reason,
        cancel_attempt: 1,
      });
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
      expect(
        mock.mock.calls.filter(
          ([url, init]) => String(url).endsWith("/v1/transactions") && init?.method === "POST"
        )
      ).toHaveLength(1);
      expect(
        refused.mock.calls.filter(([, event]) => event.event === "sdp_money_refused")
      ).toHaveLength(1);
    }
  );

  it.each(["key revocation", "member removal"] as const)(
    "atomically wakes cancellation before the ordinary check after %s (PRO-2470)",
    async (action) => {
      const mock = await ready();
      const db = getDb(env);
      const apiKeyId = "key_fireblocks_revoked_pending";
      if (action === "key revocation") {
        await useTransferApiKey(apiKeyId, ["transfers.execute"]);
      } else {
        await db.execute(
          "INSERT INTO users (id, email, status) VALUES ('usr_removing_admin', 'removing-admin@example.com', 'active')"
        );
        await db.execute(
          "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES ('mem_removing_admin', ?, 'usr_removing_admin', 'admin', 'active')",
          [ORGANIZATION_ID]
        );
      }
      const response = await send(`fireblocks-recovery-${action}`);
      expect(response.status, await response.clone().text()).toBe(200);
      const transfer = (await response.json()).data.transfer;
      expect(await recordedProposal(transfer.id)).toMatchObject({
        status: "processing",
        provider_reference: "fb-proposal",
        initiated_by_principal:
          action === "key revocation"
            ? { kind: "api_key", apiKeyId }
            : { kind: "member", userId: USER_ID },
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      const ordinaryCheckAt = new Date(Date.now() + 3_600_000).toISOString();
      await db.execute(
        "UPDATE custody_proposals SET next_check_at = ? WHERE payment_transfer_id = ?",
        [ordinaryCheckAt, transfer.id]
      );
      const schedule = (executor: DatabaseExecutor = db) =>
        executor.queryOne<{ next_check_at: string; recheck_requested_at: string | null }>(
          "SELECT next_check_at, recheck_requested_at FROM custody_proposals WHERE payment_transfer_id = ?",
          [transfer.id]
        );
      const authority = (executor: DatabaseExecutor = db) =>
        action === "key revocation"
          ? executor.queryOne("SELECT status FROM api_keys WHERE id = ?", [apiKeyId])
          : executor.queryOne("SELECT status FROM organization_members WHERE id = ?", [
              "mem_fireblocks_byok",
            ]);
      const withdrawAuthority = async (tx: DatabaseExecutor) => {
        if (action === "key revocation") {
          const service = new ApiKeyService(
            tx,
            createTenantScope({ organizationId: ORGANIZATION_ID, projectId: PROJECT_ID })
          );
          expect(await service.revokeApiKey(apiKeyId, ORGANIZATION_ID, PROJECT_ID)).toMatchObject({
            alreadyRevoked: false,
          });
        } else {
          expect(
            await applyMembershipChange(tx, {
              organizationId: ORGANIZATION_ID,
              actorUserId: "usr_removing_admin",
              change: { kind: "remove", memberId: "mem_fireblocks_byok" },
            })
          ).toMatchObject({ changed: true });
        }
        expect(await authority(tx)).toEqual({
          status: action === "key revocation" ? "deactivated" : "removed",
        });
        expect(await schedule(tx)).toEqual({
          next_check_at: ordinaryCheckAt,
          recheck_requested_at: new Date().toISOString(),
        });
        // A separate connection sees neither write before the lifecycle transaction commits.
        expect(await authority()).toEqual({ status: "active" });
        expect(await schedule()).toEqual({
          next_check_at: ordinaryCheckAt,
          recheck_requested_at: null,
        });
      };
      const rollback = new Error("Roll back authority and wake");
      await expect(
        db.transaction(async (tx) => {
          await withdrawAuthority(tx);
          throw rollback;
        })
      ).rejects.toBe(rollback);
      expect(await authority()).toEqual({ status: "active" });
      expect(await schedule()).toEqual({
        next_check_at: ordinaryCheckAt,
        recheck_requested_at: null,
      });
      await runPendingProposalWorker();
      expect(mock.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(0);

      await db.transaction(withdrawAuthority);
      expect(await authority()).toEqual({
        status: action === "key revocation" ? "deactivated" : "removed",
      });
      expect(await schedule()).toEqual({
        next_check_at: ordinaryCheckAt,
        recheck_requested_at: new Date().toISOString(),
      });
      beforeCancellation = async () => {
        expect(await recordedProposal(transfer.id)).toMatchObject({ status: "processing" });
        expect(await proposalState(transfer.id)).toMatchObject({
          provider_phase: "pending",
          authorization_state: "cancel_requested",
          refusal_reason: "principal_not_live",
          cancel_attempt: 1,
          cancel_acknowledged_at: null,
        });
      };
      await runPendingProposalWorker();
      expect(await recordedProposal(transfer.id)).toMatchObject({
        status: "processing",
        signature: null,
      });
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "pending",
        authorization_state: "cancel_acknowledged",
        refusal_reason: "principal_not_live",
        cancel_attempt: 1,
        cancel_acknowledged_at: expect.any(String),
      });
      expect(required(await schedule()).recheck_requested_at).toBeNull();
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
      providerStatus = "CANCELLED";
      vi.setSystemTime(required(await schedule()).next_check_at);
      await runPendingProposalWorker();
      expect(await recordedProposal(transfer.id)).toMatchObject({
        status: "failed",
        signature: null,
        error: "The credential moving money is no longer active",
      });
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "cancelled",
        authorization_state: "cancel_acknowledged",
        refusal_reason: "principal_not_live",
      });
      expect(
        mock.mock.calls.filter(
          ([url, init]) => String(url).endsWith("/v1/transactions") && init?.method === "POST"
        )
      ).toHaveLength(1);
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
    }
  );

  it("records exact settlement and a critical event when completion wins the cancellation race", async () => {
    const mock = await ready();
    const response = await send("fireblocks-recovery-cancel-race");
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    await getDb(env).execute(
      "UPDATE organization_members SET status = 'removed' WHERE organization_id = ? AND user_id = ?",
      [ORGANIZATION_ID, USER_ID]
    );
    cancellationCompletesTransfer = true;
    const critical = vi.spyOn(rootLogger, "fatal").mockImplementation(() => undefined);
    const pending = await recoverPendingProposal(transfer.id);
    expect(pending.status).toBe("processing");
    const completed = await recoverPendingProposal(transfer.id);
    expect(completed).toMatchObject({ status: "confirmed", signature: SIG });
    expect(await proposalState(transfer.id)).toMatchObject({
      provider_phase: "completed",
      authorization_state: "refusal_alerted",
      refusal_reason: "principal_not_live",
      alerted_at: expect.any(String),
    });
    expect(critical).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "fireblocks_transfer_committed_after_refusal",
        transferId: transfer.id,
        refusalReason: "principal_not_live",
        signature: SIG,
      }),
      "fireblocks_transfer_committed_after_refusal"
    );
    expect(
      mock.mock.calls.filter(
        ([url, init]) => String(url).endsWith("/v1/transactions") && init?.method === "POST"
      )
    ).toHaveLength(1);
    expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
    critical.mockClear();
    await recoverPendingProposal(transfer.id);
    expect(critical).not.toHaveBeenCalled();
  });

  it("never borrows viewer authority to admit or cancel a revoked principal's proposal", async () => {
    const mock = await ready();
    const apiKeyId = "key_fireblocks_pending_original";
    await useTransferApiKey(apiKeyId, ["transfers.execute"]);
    const response = await send("fireblocks-recovery-viewer");
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    await getDb(env).execute("UPDATE api_keys SET status = 'revoked' WHERE id = ?", [apiKeyId]);
    await useTransferApiKey("key_fireblocks_pending_viewer", ["transfers.read"]);
    const recoveryFactory = spyOnCustodyProposalRecovery();
    mock.mockClear();
    expect(await refresh(transfer.id)).toMatchObject({ id: transfer.id, status: "processing" });
    expect(recoveryFactory).not.toHaveBeenCalled();
    expect(mock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    const stored = await recordedProposal(transfer.id);
    expect(stored.initiated_by_principal).toEqual({ kind: "api_key", apiKeyId });
    expect(await proposalState(transfer.id)).toMatchObject({
      authorization_state: "authorized",
      cancel_attempt: 0,
    });
    const schedule = await getDb(env).queryOne<{
      last_checked_at: string | null;
    }>("SELECT last_checked_at FROM custody_proposals WHERE payment_transfer_id = ?", [
      transfer.id,
    ]);
    expect(schedule?.last_checked_at).toBeNull();
  });
});

describe("manual native Fireblocks cancellation", () => {
  it("offers and sends cancellation for pending enrichment", async () => {
    const mock = await ready();
    providerStatus = "PENDING_ENRICHMENT";
    const submitted = await send();
    expect(submitted.status, await submitted.clone().text()).toBe(200);
    const transfer = (await submitted.json()).data.transfer;
    const listed = await request(`/fireblocks/proposals?walletId=${walletId}&kind=transfer`);
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect((await listed.json()).data.proposals).toMatchObject([
      { id: transfer.id, status: "PENDING_ENRICHMENT", canCancel: true },
    ]);
    const cancelled = await request(`/fireblocks/proposals/transfer/${transfer.id}/cancel`, {});
    expect(cancelled.status, await cancelled.clone().text()).toBe(200);
    expect((await cancelled.json()).data).toMatchObject({
      acknowledged: true,
      proposal: { status: "PENDING_ENRICHMENT", cancellationRequestedAt: expect.any(String) },
    });
    expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
    expect(await recordedProposal(transfer.id)).toMatchObject({ status: "processing" });
  });

  it("refuses to cancel when Fireblocks answers with another vault's transaction", async () => {
    const mock = await ready();
    const transfer = (await (await send()).json()).data.transfer;
    settlementPatch = { source: { type: "VAULT_ACCOUNT", id: "99" } };
    const response = await request(`/fireblocks/proposals/transfer/${transfer.id}/cancel`, {});
    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({
      code: "CONFLICT",
      message:
        "Fireblocks reports a conflicting request. Check the request's status before trying again.",
      details: { provider: "fireblocks", operation: "transfer.read", reason: "other_request" },
    });
    expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
    expect(await recordedProposal(transfer.id)).toMatchObject({ status: "processing" });
  });

  it.each([
    [503, 502, "CUSTODY_ERROR"],
    [401, 400, "BAD_REQUEST"],
  ] as const)(
    "answers a Fireblocks %i on the pre-cancel read with %i %s and sends no cancellation",
    async (fireblocksStatus, status, code) => {
      const mock = await ready();
      const transfer = (await (await send()).json()).data.transfer;
      const original = required(mock.getMockImplementation());
      let failedReads = 0;
      mock.mockClear().mockImplementation(async (url, init) => {
        if (init?.method === "GET" && String(url).includes("/external_tx_id/")) {
          failedReads += 1;
          return Response.json({ message: "upstream wording" }, { status: fireblocksStatus });
        }
        return original(url, init);
      });
      // The production app, so the answer is the API error handler's.
      const response = await paymentApp.request(
        `/internal/dashboard/custody/fireblocks/proposals/transfer/${transfer.id}/cancel`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Project-ID": PROJECT_ID,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: "{}",
        },
        testEnv
      );
      expect(response.status, await response.clone().text()).toBe(status);
      const answered = z.object({ error: z.object({ code: z.string() }) });
      expect(answered.parse(await response.json()).error.code).toBe(code);
      expect(failedReads).toBeGreaterThan(0);
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
      expect(await recordedProposal(transfer.id)).toMatchObject({ status: "processing" });
    }
  );

  it.each(["earlier", "later", "invalid"] as const)(
    "shows the latest valid cancellation time when the manual marker is %s",
    async (ordering) => {
      const mock = await ready();
      const transfer = (await (await send()).json()).data.transfer;
      await getDb(env).execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
        walletId,
      ]);
      await recoverPendingProposal(transfer.id);
      const proposal = await getDb(env).queryOne<{ cancel_requested_at: string }>(
        "SELECT cancel_requested_at FROM custody_proposals WHERE payment_transfer_id = ?",
        [transfer.id]
      );
      if (!proposal) throw new Error("Expected a worker cancellation attempt");
      const manualRequestedAt =
        ordering === "invalid"
          ? "invalid"
          : new Date(
              Date.parse(proposal.cancel_requested_at) + (ordering === "later" ? 60_000 : -60_000)
            ).toISOString();
      await getDb(env).execute(
        `UPDATE payment_transfers SET provider_data = jsonb_set(
           provider_data, '{fireblocksCancelRequestedAt}', to_jsonb(?::text)) WHERE id = ?`,
        [manualRequestedAt, transfer.id]
      );
      mock.mockClear();
      const listed = await request(`/fireblocks/proposals?walletId=${walletId}&kind=transfer`);
      expect(listed.status, await listed.clone().text()).toBe(200);
      expect((await listed.json()).data.proposals).toMatchObject([
        {
          id: transfer.id,
          cancellationRequestedAt:
            ordering === "later" ? manualRequestedAt : proposal.cancel_requested_at,
        },
      ]);
      expect(mock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    }
  );

  it.each([1, 2])(
    "bounds fresh reads after %i competing unchanged status writes",
    async (conflicts) => {
      const mock = await ready();
      const transfer = (await (await send()).json()).data.transfer;
      const original = mock.getMockImplementation();
      if (!original) throw new Error("Expected provider transport");
      let reads = 0;
      mock.mockClear().mockImplementation(async (url, init) => {
        const response = await original(url, init);
        if (init?.method === "GET" && String(url).includes("/external_tx_id/")) {
          reads += 1;
          if (reads <= conflicts) {
            await runWithSystemDatabaseIdentity("cron:reconcile-fireblocks-proposals", async () => {
              const ledger = systemProposalLedger(testEnv);
              const identity = {
                transferId: transfer.id,
                organizationId: ORGANIZATION_ID,
                projectId: PROJECT_ID,
              };
              const row = await ledger.repo.getTransferById(identity);
              const proposal = await ledger.proposals.getForTransfer(identity);
              if (row === null || proposal === null) throw new Error("Missing proposal");
              await applyProposalEvent(ledger, row, proposal, {
                type: "observed",
                at: new Date().toISOString(),
                phase: "pending",
                providerTransactionId: "fb-proposal",
                providerStatus: "PENDING_AUTHORIZATION",
                providerSubStatus: null,
              });
            });
          }
        }
        return response;
      });
      const response = await request(`/fireblocks/proposals/transfer/${transfer.id}/cancel`, {});
      expect(response.status, await response.clone().text()).toBe(conflicts === 1 ? 200 : 409);
      if (conflicts === 1) expect((await response.json()).data.acknowledged).toBe(true);
      else expect(reads).toBe(2);
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(
        conflicts === 1 ? 1 : 0
      );
    }
  );

  it.each([true, false])(
    "lists a worker cancellation attempt after acknowledgment %s without another provider mutation",
    async (accepted) => {
      const mock = await ready();
      const transfer = (await (await send()).json()).data.transfer;
      cancellationAccepted = accepted;
      await getDb(env).execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
        walletId,
      ]);
      await recoverPendingProposal(transfer.id);
      const proposal = await getDb(env).queryOne<{ cancel_requested_at: string }>(
        "SELECT cancel_requested_at FROM custody_proposals WHERE payment_transfer_id = ?",
        [transfer.id]
      );
      expect(proposal?.cancel_requested_at).toEqual(expect.any(String));
      mock.mockClear();
      const listed = await request(`/fireblocks/proposals?walletId=${walletId}&kind=transfer`);
      expect(listed.status, await listed.clone().text()).toBe(200);
      expect((await listed.json()).data.proposals).toMatchObject([
        {
          id: transfer.id,
          status: "PENDING_AUTHORIZATION",
          cancellationRequestedAt: proposal?.cancel_requested_at,
          canCancel: true,
        },
      ]);
      expect(mock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    }
  );

  it.each(["before cancellation", "after cancellation"] as const)(
    "preserves a competing observation %s",
    async (race) => {
      const mock = await ready();
      const submitted = await send();
      const transfer = (await submitted.json()).data.transfer;
      const original = mock.getMockImplementation();
      if (!original) throw new Error("Expected provider transport");
      let reads = 0;
      mock.mockClear().mockImplementation(async (url, init) => {
        const response = await original(url, init);
        if (init?.method === "GET" && String(url).includes("/external_tx_id/")) {
          reads += 1;
          if (reads === (race === "before cancellation" ? 1 : 2)) {
            await runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", async () => {
              const ledger = systemProposalLedger(testEnv);
              const identity = {
                transferId: transfer.id,
                organizationId: ORGANIZATION_ID,
                projectId: PROJECT_ID,
              };
              const row = await ledger.repo.getTransferById(identity);
              const proposal = await ledger.proposals.getForTransfer(identity);
              if (row === null || proposal === null) throw new Error("Missing proposal");
              await applyProposalEvent(ledger, row, proposal, {
                type: "observed",
                at: new Date().toISOString(),
                phase: "executing",
                providerTransactionId: "fb-proposal",
                providerStatus: "BROADCASTING",
                providerSubStatus: null,
              });
            });
          }
        }
        return response;
      });
      const response = await request(`/fireblocks/proposals/transfer/${transfer.id}/cancel`, {});
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await response.json()).data).toMatchObject({
        acknowledged: race === "after cancellation",
        proposal: { status: "BROADCASTING" },
      });
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(
        race === "before cancellation" ? 0 : 1
      );
      expect((await recordedProposal(transfer.id)).status).toBe("processing");
      expect(await proposalState(transfer.id)).toMatchObject({
        provider_phase: "executing",
        authorization_state: "authorized",
      });
    }
  );

  it.each(["CANCELLED", "PENDING_AUTHORIZATION", "COMPLETED"] as const)(
    "records %s without treating an acknowledgement as a final verdict",
    async (resultStatus) => {
      const mock = await ready();
      const submitted = await send();
      const transfer = (await submitted.json()).data.transfer;
      const original = mock.getMockImplementation();
      if (!original) throw new Error("Expected provider transport");
      mock.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/cancel")) {
          providerStatus = resultStatus;
          return Response.json({ success: true });
        }
        return original(url, init);
      });
      const listed = await request(`/fireblocks/proposals?walletId=${walletId}&kind=transfer`);
      expect(listed.status, await listed.clone().text()).toBe(200);
      expect((await listed.json()).data.proposals).toMatchObject([
        { id: transfer.id, kind: "transfer", canCancel: true },
      ]);
      const key = crypto.randomUUID();
      const path = `/fireblocks/proposals/transfer/${transfer.id}/cancel`;
      const response = await request(path, {}, PROJECT_ID, key);
      expect(response.status, await response.clone().text()).toBe(200);
      expect((await response.json()).data).toMatchObject({
        acknowledged: true,
        proposal: { status: resultStatus, cancellationRequestedAt: expect.any(String) },
      });
      expect((await request(path, {}, PROJECT_ID, key)).status).toBe(200);
      expect(mock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(1);
      const final = await getDb(env).queryOne<{ status: string; signature: string | null }>(
        "SELECT status, signature FROM payment_transfers WHERE id = ?",
        [transfer.id]
      );
      let expectedTransferStatus: string;
      switch (resultStatus) {
        case "CANCELLED":
          expectedTransferStatus = "failed";
          break;
        case "PENDING_AUTHORIZATION":
          expectedTransferStatus = "processing";
          break;
        case "COMPLETED":
          expectedTransferStatus = "confirmed";
          break;
        default: {
          const exhaustive: never = resultStatus;
          throw new Error(`Unexpected Fireblocks proposal status: ${String(exhaustive)}`);
        }
      }
      expect(final?.status).toBe(expectedTransferStatus);
      if (resultStatus === "COMPLETED") expect(final?.signature).toBe(SIG);
    }
  );
});
