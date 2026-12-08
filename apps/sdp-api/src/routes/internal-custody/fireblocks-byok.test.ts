import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import type { Proposal } from "@sdp/custody/outcome";
import { runInClusterScope } from "@sdp/rpc/scope";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import {
  address,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
} from "@solana/kit";
import { type Context, Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { FireblocksCsrRepository } from "@/db/repositories/fireblocks-csr.repository";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import { AppError } from "@/lib/errors";
import { kvStoreMiddleware } from "@/middleware/kv-store";
import * as events from "@/runtime/money-path-events";
import { readFireblocksSigningProposal } from "@/services/custody/fireblocks-proposal-reconciliation";
import { trackFireblocksProposals } from "@/services/custody/fireblocks-proposal-tracking";
import { eraseExpiredFireblocksCsrs } from "@/services/custody/fireblocks-registration.service";
import { checkDueProviderPolicies } from "@/services/custody/provider-policy";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { reconcileFireblocksProposals } from "@/services/jobs/reconcile-fireblocks-proposals";
import { ProviderCredentialSecretCleanupStore } from "@/services/stores/provider-credential-secret-cleanup.store";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { stubCredentialSecretStore } from "@/test/helpers/credential-secret-store";
import { seedByokCustodyWallet } from "@/test/helpers/custody";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { required } from "@/test/helpers/required";
import { fromProvider, safeProxyBase, safeProxyRequest } from "@/test/helpers/safe-proxy";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { internalCustody } from "./index";

const ORGANIZATION_ID = "org_fireblocks_byok";
const USER_ID = "usr_fireblocks_byok";
const PROJECT_ID = "prj_fireblocks_byok";
const ADDRESS = syntheticAddress(1);
const OTHER_ADDRESS = syntheticAddress(2);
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
let auditContext: Context<{ Bindings: Env }>;
let app: Hono<{ Bindings: Env }>;
const testEnv: Env = {
  ...env,
  SDP_DEPLOYMENT_MODE: "self_hosted",
  CREDENTIAL_SECRET_STORE_BACKEND: "gcp_secret_manager",
  GCP_SECRET_MANAGER_PROJECT_ID: "sdp-test",
  CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
};
let secretManager: ReturnType<typeof stubCredentialSecretStore>;

/** The secret version a stored credential's requests name to Safe Proxy. */
async function credentialRef(providerCredentialId: string): Promise<string> {
  const row = z
    .object({ secret_version_ref: z.string() })
    .parse(
      await getDb(env).queryOne(
        "SELECT secret_version_ref FROM provider_credentials WHERE id = ?",
        [providerCredentialId]
      )
    );
  return row.secret_version_ref;
}

/** The Fireblocks path, without its query, of a request the API sent through Safe Proxy. */
function fireblocksPath(input: string | URL | Request): string {
  const sent = required(safeProxyRequest(new Request(input)));
  return new URL(sent.path, safeProxyBase(sent.provider, sent.cluster)).pathname;
}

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

/** The token-catalogue entry resolveFireblocksTransferAsset matches for the sandbox USDC mint. */
function usdcCatalogueEntry() {
  const mint = wellKnownMint("USDC", "devnet");
  if (!mint) throw new Error("The devnet USDC mint is missing from the well-known tokens");
  return {
    id: "USDC_TEST",
    type: "SOL_ASSET",
    nativeAsset: "SOL_TEST",
    issuerAddress: mint,
    decimals: 6,
  };
}

function providerResponse(address = ADDRESS) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = fireblocksPath(url);
    if (path === "/v1/tap/active_policy") return fromProvider({ policy: { rules: [] } });
    if (path === "/v1/supported_assets") return fromProvider([usdcCatalogueEntry()]);
    return fromProvider({ addresses: [{ address }] });
  });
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
  testEnv.SDP_RELEASE_CHANNEL = "experimental";
  secretManager = stubCredentialSecretStore(testEnv);
  await seedTestDatabase(env);
  await clearKVStores(env);
  token = await seedCustodyAdmin(testEnv, {
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    projectId: PROJECT_ID,
    tier: "enterprise",
  });
  await setOrganizationProviderOverrides(getDb(env), ORGANIZATION_ID, {
    custody: { fireblocks: true },
  });
  // Each test gets its own Fireblocks API key: resolveFireblocksTransferAsset
  // caches the supported-assets catalogue per key for five minutes, so a shared
  // key would make one test's provider-read counts depend on another's.
  fields.apiKey = `tenant-fireblocks-key-${crypto.randomUUID()}`;
  body.fields.apiKey = fields.apiKey;
  app = new Hono<{ Bindings: Env }>();
  app.use("*", kvStoreMiddleware());
  app.use("*", async (c, next) => {
    c.set("requestId", "req_fireblocks_byok");
    auditContext = c;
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
afterEach(() => vi.restoreAllMocks());

/**
 * Approval-gated RAW and program-call rules on every vault: what recurring payments,
 * batches and Earn sign through. A test about the Transfer judgement includes them so
 * the other operations do not decide the wallet's observation.
 */
const GATED_SIGNING_RULES = ["RAW", "PROGRAM_CALL"].map((transactionType) => ({
  type: "TRANSFER",
  transactionType,
  asset: "*",
  src: { ids: [["*", "VAULT", "*"]] },
  action: "2-TIER",
}));

describe("Fireblocks BYOK lifecycle on experimental", () => {
  it("refuses stable CSR and discovery before provider calls or writes", async () => {
    const fetch = providerResponse();
    const pendingCsrs = () =>
      getDb(env).queryOne<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND encrypted_private_key IS NOT NULL`,
        [ORGANIZATION_ID, PROJECT_ID]
      );
    const beforeCsrs = await pendingCsrs();
    expect(beforeCsrs?.count).toBeGreaterThan(0);
    const before = await getDb(env).queryMany(
      "SELECT id, status FROM provider_credentials WHERE organization_id = ? ORDER BY id",
      [ORGANIZATION_ID]
    );
    testEnv.SDP_RELEASE_CHANNEL = "stable";
    fetch.mockClear();
    const discoveryFields = { apiKey: fields.apiKey, signingKeyId: fields.signingKeyId };
    for (const [path, payload] of [
      ["/fireblocks/csr", undefined],
      ["/fireblocks/csr", {}],
      ["/fireblocks/vaults/discover", discoveryFields],
    ] as const) {
      const response = await request(path, payload);
      expect(response.status, await response.clone().text()).toBe(403);
      expect(await response.text()).toContain("custody_provider_not_in_release_channel");
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await getDb(env).queryMany(
        "SELECT id, status FROM provider_credentials WHERE organization_id = ? ORDER BY id",
        [ORGANIZATION_ID]
      )
    ).toEqual(before);
    expect(await pendingCsrs()).toEqual(beforeCsrs);
  });

  it("stores credentials in Secret Manager, attaches the vault with one read, checks its policy and replays completion", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    // The observation follows setup in the background; the periodic queue does the same work.
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(
      `${safeProxyBase("fireblocks", "devnet")}/v1/vault/accounts/0/SOL_TEST/addresses_paginated`,
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          "sdp-credential-ref": await credentialRef(connected.providerCredential.id),
        }),
      })
    );
    const detail = await request(`/connections/${connected.connectionId}`);
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "missing",
      reason: "no_policy",
    });
    expect(secretManager.writes).toHaveLength(1);
    const { payload } = required(secretManager.writes[0]);
    expect(payload).toMatchObject({
      apiKey: fields.apiKey,
      vaultAccountId: "0",
      apiSecretPem: expect.stringContaining("BEGIN PRIVATE KEY"),
    });
    expect(payload).not.toHaveProperty("signingKeyId");
    expect(
      await getDb(env).queryOne(
        "SELECT encrypted_private_key FROM fireblocks_csr_requests WHERE id = ?",
        [fields.signingKeyId]
      )
    ).toEqual({ encrypted_private_key: null });
    const replay = await request(
      `/connections/${connected.connectionId}/complete-installation`,
      {}
    );
    expect(replay.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    const listed = await request("/connections?provider=fireblocks");
    expect(listed.status).toBe(200);
    const serialized = JSON.stringify(await listed.json());
    expect(serialized).toContain(connected.connectionId);
    expect(serialized).not.toContain(fields.apiKey);
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    const wallet = await getDb(env).queryOne(
      "SELECT wallet_id, public_key FROM custody_wallets WHERE custody_connection_id = ?",
      [connected.connectionId]
    );
    expect(wallet).toEqual({ wallet_id: "fb_0", public_key: ADDRESS });
  });

  it("reports missing coverage when the USDC rule lets the credential move funds alone", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              {
                type: "TRANSFER",
                asset: "SOL_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
              {
                type: "TRANSFER",
                asset: "USDC_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "ALLOW",
              },
            ],
          },
        });
      if (path === "/v1/supported_assets") return fromProvider([usdcCatalogueEntry()]);
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "missing",
      reason: "no_policy",
    });
  });

  it("reports missing coverage when a bare program-call ALLOW sits beside a gated Transfer rule", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              {
                type: "TRANSFER",
                asset: "SOL_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
              {
                type: "TRANSFER",
                transactionType: "PROGRAM_CALL",
                asset: "*",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "ALLOW",
              },
            ],
          },
        });
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    // Recurring payments, batches and Earn sign as program calls, so a gated
    // transfer rule does not cover an ungated program-call rule.
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "missing",
      reason: "no_policy",
    });
  });

  it("detects coverage from a gated Transfer rule alone when no RAW or program-call rule exists", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              {
                type: "TRANSFER",
                asset: "SOL_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
            ],
          },
        });
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    // Fireblocks blocks RAW and program-call requests no rule matches, so their
    // absence is covered and the gated Transfer rule decides.
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "present",
      reason: "policy_detected",
    });
  });

  it("detects a gated USDC rule despite an unrelated asset's allow rule", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              ...GATED_SIGNING_RULES,
              {
                type: "TRANSFER",
                asset: "ETH",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "ALLOW",
              },
              {
                type: "TRANSFER",
                asset: "USDC_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
            ],
          },
        });
      if (path === "/v1/supported_assets") return fromProvider([usdcCatalogueEntry()]);
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "present",
      reason: "policy_detected",
    });
  });

  it("reports a proven missing wallet even when the token catalogue read fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              {
                type: "TRANSFER",
                asset: "SOL_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "ALLOW",
              },
              {
                type: "TRANSFER",
                asset: "ETH",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
            ],
          },
        });
      if (path === "/v1/supported_assets") return fromProvider("catalogue down", { status: 500 });
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    // The native allow rule already proves the credential can move funds alone;
    // the gated ETH rule only asks for the catalogue, whose failure must not
    // turn the proven finding into an unknown.
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "missing",
      reason: "no_policy",
    });
  });

  it("reports missing signing coverage when the token catalogue read fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              {
                type: "TRANSFER",
                asset: "ETH",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "2-TIER",
              },
              {
                type: "TRANSFER",
                transactionType: "RAW",
                asset: "*",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "ALLOW",
              },
            ],
          },
        });
      if (path === "/v1/supported_assets") return fromProvider("catalogue down", { status: 500 });
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    // The Transfer verdict is unknown without the catalogue, but the bare RAW
    // ALLOW is proven, which no catalogue read can revise.
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "missing",
      reason: "no_policy",
    });
  });

  it("keeps an unreadable USDC rule from reporting missing coverage", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = fireblocksPath(url);
      if (path === "/v1/tap/active_policy")
        return fromProvider({
          policy: {
            rules: [
              ...GATED_SIGNING_RULES,
              {
                type: "TRANSFER",
                asset: "USDC_TEST",
                src: { ids: [["*", "VAULT", "*"]] },
                action: "MAYBE",
              },
            ],
          },
        });
      if (path === "/v1/supported_assets") return fromProvider([usdcCatalogueEntry()]);
      return fromProvider({ addresses: [{ address: ADDRESS }] });
    });
    const connected = await connect();
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const detail = await request(`/connections/${connected.connectionId}`);
    expect((await detail.json()).data.connection.providerPolicy).toMatchObject({
      status: "unknown",
      reason: "unsupported_response",
    });
  });

  it("pins production to SOL and rejects browser URL or asset overrides", async () => {
    const fetch = providerResponse();
    await connect(`${PROJECT_ID}_production`);
    expect(String(required(fetch.mock.calls[0])[0])).toBe(
      `${safeProxyBase("fireblocks", "mainnet-beta")}/v1/vault/accounts/0/SOL/addresses_paginated`
    );
    for (const extra of [
      { apiBaseUrl: "https://other.invalid" },
      { assetId: "SOL" },
      { apiSecretPem: "client-supplied-key" },
    ]) {
      expect(
        (await request("/provider-credentials", { ...body, fields: { ...body.fields, ...extra } }))
          .status
      ).toBe(400);
    }
  });

  it("keeps Privy and Fireblocks setup independent and refuses cross-provider replacement", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    const first = await request("/provider-credentials", body);
    const connectionId = (await first.json()).data.connectionId;
    const privy = {
      provider: "privy",
      fields: { credentialLabel: "Privy", scope: "project", appId: "app", appSecret: "secret" },
    };
    expect((await request("/provider-credentials", privy)).status).toBe(201);
    expect((await request(`/connections/${connectionId}/provider-credentials`, privy)).status).toBe(
      404
    );
    expect((await request("/provider-credentials", body)).status).toBe(409);
  });

  it("rejects invalid credentials without creating or signing a wallet", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(fromProvider("denied", { status: 401 }));
    const created = (await (await request("/provider-credentials", body)).json()).data;
    const checked = await request(`/connections/${created.connectionId}/complete-installation`, {});
    expect((await checked.json()).data.completion).toMatchObject({
      status: "failed",
      code: "invalid_credentials",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      await getDb(env).queryMany("SELECT id FROM custody_wallets WHERE custody_connection_id = ?", [
        created.connectionId,
      ])
    ).toEqual([]);
  });

  it("requires an explicit matching rotation provider before credential I/O", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    fetch.mockClear();
    for (const payload of [
      { fields: { appId: "app", appSecret: "secret" } },
      { provider: "fireblocks", fields: { appId: "app", appSecret: "secret" } },
      { provider: "privy", fields: { appId: "app", appSecret: "secret" } },
    ]) {
      const response = await request(
        `/provider-credentials/${connected.providerCredential.id}/rotate`,
        payload
      );
      expect(response.status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
    const credentials = await getDb(env).queryMany(
      "SELECT id FROM provider_credentials WHERE organization_id = ?",
      [ORGANIZATION_ID]
    );
    expect(credentials).toHaveLength(1);
  });

  it("refuses a rotation naming another vault than its Connections hold before any candidate or secret write", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    const registration = await newRegistration();
    fetch.mockClear();

    const response = await request(
      `/provider-credentials/${connected.providerCredential.id}/rotate`,
      { provider: "fireblocks", fields: { ...registration, vaultAccountId: "1" } }
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error.details).toEqual({ reason: "provider_account_mismatch" });
    expect(
      await getDb(env).queryMany(
        "SELECT id FROM provider_credentials WHERE rotated_from_provider_credential_id = ?",
        [connected.providerCredential.id]
      )
    ).toEqual([]);
    // The one write is the submission's own.
    expect(secretManager.writes).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rotates to a new API key on the same vault, since Fireblocks never compares credential fingerprints, and rolls back", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    fetch.mockImplementation(async () => fromProvider({ addresses: [{ address: OTHER_ADDRESS }] }));
    const rejected = await request(
      `/provider-credentials/${connected.providerCredential.id}/rotate`,
      { provider: "fireblocks", fields: { ...(await newRegistration()), apiKey: "foreign-key" } }
    );
    // The vault's address binds the account: a credential that reads another address is refused.
    expect((await rejected.json()).data.rotation).toEqual({
      status: "failed",
      code: "provider_account_mismatch",
    });
    fetch.mockImplementation(async () => fromProvider({ addresses: [{ address: ADDRESS }] }));
    const rotated = await request(
      `/provider-credentials/${connected.providerCredential.id}/rotate`,
      {
        provider: "fireblocks",
        fields: { ...(await newRegistration()), apiKey: "replacement-key" },
      }
    );
    const rotation = (await rotated.json()).data;
    expect(rotation.rotation.status).toBe("success");
    expect(rotation.providerCredential.provider).toBe("fireblocks");
    const fingerprintOf = async (id: string) =>
      z
        .object({ credential_fingerprint: z.string() })
        .parse(
          await getDb(env).queryOne(
            "SELECT credential_fingerprint FROM provider_credentials WHERE id = ?",
            [id]
          )
        ).credential_fingerprint;
    const candidateFingerprint = await fingerprintOf(rotation.providerCredential.id);
    expect(candidateFingerprint).toBe(
      "sha256:2eab5c9342365eb3d04558e4daa59ea17de6c3088e076fb98d3fb784f7b984c7"
    );
    expect(await fingerprintOf(connected.providerCredential.id)).not.toBe(candidateFingerprint);
    const rolledBack = await request(
      `/provider-credentials/${rotation.providerCredential.id}/rollback-rotation`,
      {}
    );
    expect(rolledBack.status).toBe(200);
    expect(
      await getDb(env).queryOne(
        "SELECT provider_credential_id FROM custody_connections WHERE id = ?",
        [connected.connectionId]
      )
    ).toEqual({ provider_credential_id: connected.providerCredential.id });
  });

  it("resolves only the owned wallet, under its stored address, without calling Fireblocks", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    // The observation follows setup in the background; the periodic queue does the same work.
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    const wallet = required(
      await getDb(env).queryOne<{ id: string }>(
        "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
        [connected.connectionId]
      )
    );
    fetch.mockClear();
    fetch.mockImplementation(async () => fromProvider({ addresses: [{ address: OTHER_ADDRESS }] }));
    await inSandboxScope(async () => {
      const resolver = new CustodyRuntimeTargets(getDb(env), testEnv);
      const signer = await resolver.signer<"payments">(
        { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID, custodyWalletId: wallet.id },
        "payments.transfer"
      );
      expect(signer.address).toBe(ADDRESS);
      await expect(
        resolver.signer<"payments">(
          {
            organizationId: ORGANIZATION_ID,
            projectId: `${PROJECT_ID}_production`,
            custodyWalletId: wallet.id,
          },
          "payments.transfer"
        )
      ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
  it("recovers the original Earn approval after runtime withdrawal without admitting new proposals", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    const wallet = await getDb(env).queryOne<{ id: string }>(
      "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
      [connected.connectionId]
    );
    if (wallet === null) throw new Error("Missing connected wallet");
    await inSandboxScope(async () => {
      const targets = new CustodyRuntimeTargets(getDb(env), testEnv);
      const handle = await targets.transactionHandle(
        { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID, custodyWalletId: wallet.id },
        "earn.deposit"
      );
      if (handle.kind !== "transaction_proposer")
        throw new Error("Expected async transaction capability");
      const { proposer } = handle;
      fetch.mockClear();
      const binding = await proposer.prepare("attempt_earn");
      expect(fetch).not.toHaveBeenCalled();
      // The prepared transaction the proposal is for; only the custody wallet signs it.
      const unsignedTransaction = getBase64EncodedWireTransaction(
        compileTransaction(
          pipe(
            createTransactionMessage({ version: 0 }),
            (message) => setTransactionMessageFeePayer(address(binding.sourceAddress), message),
            (message) =>
              setTransactionMessageLifetimeUsingBlockhash(
                {
                  blockhash: blockhash("11111111111111111111111111111111"),
                  lastValidBlockHeight: 100n,
                },
                message
              )
          )
        )
      );
      await getDb(env).execute(
        "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
        [connected.connectionId]
      );
      testEnv.SDP_RELEASE_CHANNEL = "stable";
      fetch.mockImplementation(async (url) =>
        fromProvider(
          String(url).endsWith("/cancel")
            ? { success: true }
            : {
                id: "proposal_earn",
                status: "PENDING_AUTHORIZATION",
                externalTxId: binding.externalId,
                operation: "PROGRAM_CALL",
                assetId: binding.assetId,
                source: { type: "VAULT_ACCOUNT", id: binding.vaultAccountId },
              }
        )
      );
      expect((await proposer.read({ binding, unsignedTransaction }))?.phase).toBe("pending");
      expect(await proposer.cancel({ binding, unsignedTransaction })).toBe(true);
      await expect(proposer.prepare("another-attempt")).rejects.toThrow();
      const count = fetch.mock.calls.length;
      await getDb(env).execute(
        "UPDATE custody_connections SET provider_account_fingerprint = 'different-account' WHERE id = ?",
        [connected.connectionId]
      );
      await expect(proposer.read({ binding, unsignedTransaction })).rejects.toThrow(
        "does not match"
      );
      expect(fetch).toHaveBeenCalledTimes(count);
    });
  });

  it("provisions an additional vault with tenant credentials and reuses its fetched address", async () => {
    const fetch = providerResponse();
    const connected = await connect();
    fetch.mockReset();
    fetch
      .mockResolvedValueOnce(fromProvider({ id: "42" }))
      .mockResolvedValueOnce(fromProvider({}))
      .mockResolvedValueOnce(fromProvider({ addresses: [{ address: OTHER_ADDRESS }] }));
    const resolver = new CustodyRuntimeTargets(getDb(env), testEnv);
    const wallet = await inSandboxScope(() =>
      resolver.createConnectionWallet({
        auditContext,
        creationReason: "wallet_api",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        connectionId: connected.connectionId,
        label: "Operations",
        purpose: "transfer",
      })
    );
    expect(wallet).toMatchObject({
      walletId: "fb_42",
      publicKey: OTHER_ADDRESS,
      custodyConnectionId: connected.connectionId,
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    const ref = await credentialRef(connected.providerCredential.id);
    for (const [, init] of fetch.mock.calls)
      expect(new Headers(init?.headers).get("sdp-credential-ref")).toBe(ref);
  });

  it("reserves GCP credentials before writing and includes Fireblocks containers in cleanup", async () => {
    secretManager.factory.mockRestore();
    const projectId = testEnv.GCP_SECRET_MANAGER_PROJECT_ID;
    onTestFinished(() => {
      testEnv.GCP_SECRET_MANAGER_PROJECT_ID = projectId;
      testEnv.GCP_SECRET_MANAGER_SECRET_PREFIX = undefined;
      testEnv.GCP_SECRET_MANAGER_API_BASE_URL = undefined;
    });
    testEnv.GCP_SECRET_MANAGER_PROJECT_ID = "fireblocks-test";
    testEnv.GCP_SECRET_MANAGER_SECRET_PREFIX = "sdp-provider-credentials";
    testEnv.GCP_SECRET_MANAGER_API_BASE_URL = "https://gcp-fireblocks.test";
    let sawReservation = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "metadata.google.internal")
        return url.pathname.endsWith("/numeric-project-id")
          ? new Response("1234567890")
          : Response.json({ access_token: "test-token", expires_in: 300 });
      if (url.searchParams.has("secretId")) return Response.json({});
      if (url.pathname.endsWith(":addVersion")) {
        const creating = await getDb(env).queryOne(
          "SELECT provider, status, secret_next_scan_at FROM provider_credentials WHERE organization_id = ?",
          [ORGANIZATION_ID]
        );
        expect(creating).toMatchObject({
          provider: "fireblocks",
          status: "creating",
          secret_next_scan_at: expect.anything(),
        });
        sawReservation = true;
        return Response.json({
          name: `${url.pathname.slice(4, -":addVersion".length).replace("projects/fireblocks-test/", "projects/1234567890/")}/versions/1`,
        });
      }
      throw new Error("Unexpected GCP request");
    });
    const submitted = await request("/provider-credentials", body);
    expect(submitted.status, await submitted.clone().text()).toBe(201);
    expect(sawReservation).toBe(true);
    const { data } = await submitted.json();
    const cleanup = new ProviderCredentialSecretCleanupStore(getDb(env));
    expect(await cleanup.listDueContainers(new Date(Date.now() + 60_000), 10)).toEqual([
      expect.objectContaining({ id: data.providerCredential.id }),
    ]);
  });
});

describe("Fireblocks CSR security", () => {
  it("keeps repository reads, claims and retirement bound to the CSR's project and tenant", async () => {
    providerResponse();
    const connected = await connect();
    const { signingKeyId } = await newRegistration();
    const repo = new FireblocksCsrRepository(getDb(env));
    const scope = { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID };
    const original = await repo.getForDiscovery(scope, signingKeyId);
    expect(original).not.toBeNull();
    for (const other of [
      { ...scope, projectId: `${PROJECT_ID}_production` },
      { ...scope, organizationId: "org_another" },
    ]) {
      expect(await repo.getForDiscovery(other, signingKeyId)).toBeNull();
      expect(await repo.claimForRegistration(other, signingKeyId, "another-request")).toBeNull();
      await repo.retire(other, signingKeyId, connected.providerCredential.id);
      expect(await repo.getForDiscovery(scope, signingKeyId)).toEqual(original);
    }
    expect(await repo.claimForRegistration(scope, signingKeyId, "owner-request")).toEqual(original);
    expect(await repo.claimForRegistration(scope, signingKeyId, "other-request")).toBeNull();
    expect(await repo.claimForRegistration(scope, signingKeyId, "owner-request")).toEqual(original);
    expect(await repo.getForDiscovery(scope, signingKeyId)).toBeNull();
    await repo.retire(scope, signingKeyId, connected.providerCredential.id);
    expect(await repo.claimForRegistration(scope, signingKeyId, "owner-request")).toBeNull();
  });

  it("returns only public material, encrypts the key, and isolates projects and tenants", async () => {
    const response = await request("/fireblocks/csr");
    const { data } = await response.json();
    expect(Object.keys(data.csr).sort()).toEqual(["csrPem", "expiresAt", "id"]);
    expect(data.csr.id).toBe(fields.signingKeyId);
    expect(data.csr.csrPem).toContain("BEGIN CERTIFICATE REQUEST");
    expect(JSON.stringify(data)).not.toContain("PRIVATE KEY");
    const stored = required(
      await getDb(env).queryOne<{ encrypted_private_key: string | null }>(
        "SELECT encrypted_private_key FROM fireblocks_csr_requests WHERE id = ?",
        [fields.signingKeyId]
      )
    );
    expect(required(stored.encrypted_private_key)).not.toContain("PRIVATE KEY");
    expect(
      (await (await request("/fireblocks/csr", undefined, `${PROJECT_ID}_production`)).json()).data
        .csr
    ).toBeNull();
    expect((await request("/provider-credentials", body, `${PROJECT_ID}_production`)).status).toBe(
      404
    );
    const hidden = await runWithTenantDatabaseIdentity({ organizationId: "org_another" }, () =>
      getDb(env).queryMany("SELECT * FROM fireblocks_csr_requests")
    );
    expect(hidden).toEqual([]);
  });

  it("deduplicates concurrent CSR generation and preserves submission replay after key retirement", async () => {
    const key = crypto.randomUUID();
    const responses = await Promise.all([
      request("/fireblocks/csr", {}, PROJECT_ID, key),
      request("/fireblocks/csr", {}, PROJECT_ID, key),
    ]);
    const successful = responses.find((response) => response.status === 201);
    if (!successful) throw new Error("Expected a successful CSR request");
    for (const response of responses) {
      if (response.status === 409) {
        expect((await response.json()).error.code).toBe("IDEMPOTENCY_KEY_IN_FLIGHT");
      } else expect(response.status).toBe(201);
    }
    const first = (await successful.json()).data.csr;
    const csrReplay = await request("/fireblocks/csr", {}, PROJECT_ID, key);
    expect(csrReplay.status).toBe(201);
    expect((await csrReplay.json()).data.csr).toEqual(first);
    expect(first.id).not.toBe(fields.signingKeyId);
    const previous = (await (await request("/fireblocks/csr", undefined)).json()).data.csr;
    expect(previous.id).toBe(first.id);
    const payload = { ...body, fields: { ...body.fields, signingKeyId: first.id } };
    const submissionKey = crypto.randomUUID();
    const submitted = await request("/provider-credentials", payload, PROJECT_ID, submissionKey);
    expect(submitted.status).toBe(201);
    const submittedData = (await submitted.json()).data;
    const replay = await request("/provider-credentials", payload, PROJECT_ID, submissionKey);
    expect(replay.status).toBe(201);
    expect((await replay.json()).data.providerCredential.id).toBe(
      submittedData.providerCredential.id
    );
    expect(
      (
        await request(
          "/provider-credentials",
          { ...payload, fields: { ...payload.fields, apiKey: "changed" } },
          PROJECT_ID,
          submissionKey
        )
      ).status
    ).toBe(409);
  });

  it("stores the generated CSR's private key as the credential Safe Proxy signs with", async () => {
    const { data } = await (await request("/fireblocks/csr")).json();
    const publicKey = execFileSync("openssl", ["req", "-pubkey", "-noout"], {
      input: data.csr.csrPem,
      encoding: "utf8",
    });
    providerResponse();
    await connect();
    const { apiSecretPem } = z
      .object({ apiSecretPem: z.string() })
      .parse(required(secretManager.writes[0]).payload);
    expect(createPublicKey(apiSecretPem).export({ type: "spki", format: "der" })).toEqual(
      createPublicKey(publicKey).export({ type: "spki", format: "der" })
    );
  });

  it("refuses expired registrations and erases their staging keys", async () => {
    await getDb(env).execute(
      "UPDATE fireblocks_csr_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      [fields.signingKeyId]
    );
    expect((await (await request("/fireblocks/csr")).json()).data.csr).toBeNull();
    expect((await request("/provider-credentials", body)).status).toBe(404);
    await eraseExpiredFireblocksCsrs(getDb(env));
    expect(
      await getDb(env).queryOne(
        "SELECT encrypted_private_key FROM fireblocks_csr_requests WHERE id = ?",
        [fields.signingKeyId]
      )
    ).toEqual({ encrypted_private_key: null });
  });

  it("requires an entitled credential administrator and bounds RSA generation", async () => {
    // The setup CSR may have landed in a different rate-limit window.
    await clearKVStores(env);
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await newRegistration();
    await newRegistration();
    await newRegistration();
    expect((await request("/fireblocks/csr", {})).status).toBe(429);
    await setOrganizationProviderOverrides(getDb(env), ORGANIZATION_ID, {
      custody: { fireblocks: false },
    });
    expect((await request("/fireblocks/csr")).status).toBe(403);
  });
});

describe("Fireblocks vault discovery and selection", () => {
  it("lists named Solana vaults with a CSR-authenticated request and keeps pagination on the Fireblocks host", async () => {
    const csr = (await (await request("/fireblocks/csr")).json()).data.csr.csrPem;
    const publicKey = execFileSync("openssl", ["req", "-pubkey", "-noout"], {
      input: csr,
      encoding: "utf8",
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://sandbox-api.fireblocks.io");
      expect(url.pathname).toBe("/v1/vault/accounts_paged");
      expect(url.searchParams.get("assetId")).toBe("SOL_TEST");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("X-API-Key")).toBe(fields.apiKey);
      const jwt = required(headers.get("Authorization")).slice(7).split(".");
      if (jwt.length !== 3) throw new Error("Missing JWT");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(`${jwt[0]}.${jwt[1]}`),
          publicKey,
          Buffer.from(jwt[2], "base64url")
        )
      ).toBe(true);
      expect(JSON.parse(Buffer.from(jwt[1], "base64url").toString())).toMatchObject({
        sub: fields.apiKey,
        uri: url.pathname + url.search,
      });
      return Response.json({
        accounts: [
          { id: "0", name: "Treasury", assets: [{ id: "SOL_TEST", total: "999" }] },
          { id: "1", name: "Other network", assets: [{ id: "SOL" }] },
        ],
        paging: { after: "page&2" },
        nextUrl: "https://untrusted.example/vaults",
      });
    });
    const input = { apiKey: fields.apiKey, signingKeyId: fields.signingKeyId };
    const result = await request("/fireblocks/vaults/discover", input);
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect((await result.json()).data).toEqual({
      vaults: [{ id: "0", name: "Treasury", hasSolanaWallet: true }],
      nextCursor: "page&2",
    });
    expect(
      (await request("/fireblocks/vaults/discover", { ...input, after: "page&2" })).status
    ).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new URL(String(required(fetch.mock.calls[1])[0])).searchParams.get("after")).toBe(
      "page&2"
    );
    expect(
      await getDb(env).queryOne(
        "SELECT claim_fingerprint, consumed_at FROM fireblocks_csr_requests WHERE id = ?",
        [fields.signingKeyId]
      )
    ).toEqual({ claim_fingerprint: null, consumed_at: null });
  });

  it("refuses cross-project and expired discovery before calling Fireblocks", async () => {
    const fetch = providerResponse();
    const input = { apiKey: fields.apiKey, signingKeyId: fields.signingKeyId };
    expect(
      (await request("/fireblocks/vaults/discover", input, `${PROJECT_ID}_production`)).status
    ).toBe(404);
    await getDb(env).execute(
      "UPDATE fireblocks_csr_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      [fields.signingKeyId]
    );
    expect((await request("/fireblocks/vaults/discover", input)).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns actionable authorization errors without echoing provider secrets", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("upstream secret body", { status: 401 })
    );
    const response = await request("/fireblocks/vaults/discover", {
      apiKey: fields.apiKey,
      signingKeyId: fields.signingKeyId,
    });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain("registration is approved");
    expect(text).not.toContain("upstream secret body");
    expect(text).not.toContain(fields.apiKey);
  });

  function selectedVaultResponses(secondStatus?: number) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(init?.method).toBe("GET");
      const path = fireblocksPath(input);
      if (path === "/v1/tap/active_policy") return fromProvider({ policy: { rules: [] } });
      if (path === "/v1/supported_assets") return fromProvider([usdcCatalogueEntry()]);
      if (path.endsWith("/addresses_paginated"))
        return fromProvider({
          addresses: [{ address: path.includes("/7/") ? OTHER_ADDRESS : ADDRESS }],
        });
      const id = required(path.split("/").at(-1));
      if (id === "7" && secondStatus) return fromProvider(null, { status: secondStatus });
      return fromProvider({
        id,
        name: id === "7" ? "Operations" : "Treasury",
        assets: [{ id: "SOL_TEST" }],
      });
    });
  }
  function selectedPayload(ids = ["0", "7"]) {
    return {
      provider: "fireblocks",
      fields: { ...body.fields, vaultAccountId: ids[0] },
      fireblocksVaultAccountIds: ids,
    };
  }

  async function connectSelectedVaults() {
    const submitted = await request("/provider-credentials", selectedPayload());
    expect(submitted.status).toBe(201);
    const data = z
      .object({
        connectionId: z.string(),
        providerCredential: z.object({ id: z.string() }),
      })
      .parse((await submitted.json()).data);
    const completed = await request(`/connections/${data.connectionId}/complete-installation`, {});
    expect((await completed.json()).data.completion.status).toBe("success");
    return data;
  }

  async function attachedState(connectionId: string) {
    return getDb(env).queryMany(
      `SELECT c.provider_credential_id, w.wallet_id, w.public_key, w.status
       FROM custody_connections c JOIN custody_wallets w ON w.custody_connection_id = c.id
       WHERE c.id = ? ORDER BY w.wallet_id`,
      [connectionId]
    );
  }

  const secondaryFailures = [
    {
      name: "forbidden",
      httpStatus: 403,
      rotation: { status: "failed", code: "invalid_credentials" },
      rollbackStatus: 409,
    },
    {
      name: "missing",
      httpStatus: 404,
      rotation: { status: "failed", code: "invalid_credentials" },
      rollbackStatus: 409,
    },
    {
      name: "changed address",
      httpStatus: 200,
      rotation: { status: "failed", code: "provider_account_mismatch" },
      rollbackStatus: 409,
    },
    {
      name: "unavailable",
      httpStatus: 500,
      rotation: { status: "retry_unknown", code: "provider_response_unknown" },
      rollbackStatus: 503,
    },
  ] as const;

  it.each(secondaryFailures)(
    "keeps all wallets on the current credential when rotation's secondary vault is $name",
    async ({ httpStatus, rotation }) => {
      const fetch = selectedVaultResponses();
      const connected = await connectSelectedVaults();
      // Inactive wallets retain the connection and can be reactivated later.
      await getDb(env).execute(
        "UPDATE custody_wallets SET status = 'inactive' WHERE custody_connection_id = ? AND wallet_id = 'fb_7'",
        [connected.connectionId]
      );
      const before = await attachedState(connected.connectionId);
      const registration = await newRegistration();
      fetch.mockClear().mockImplementation(async (input) => {
        if (String(input).includes("/7/")) {
          if (httpStatus !== 200) return fromProvider(null, { status: httpStatus });
          return fromProvider({ addresses: [{ address: ADDRESS }] });
        }
        return fromProvider({ addresses: [{ address: ADDRESS }] });
      });
      const response = await request(
        `/provider-credentials/${connected.providerCredential.id}/rotate`,
        {
          provider: "fireblocks",
          fields: { ...registration, apiKey: "replacement-key" },
        }
      );
      expect(response.status).toBe(200);
      const result = (await response.json()).data;
      expect(result.rotation).toEqual(rotation);
      expect(await attachedState(connected.connectionId)).toEqual(before);
      expect(fetch).toHaveBeenCalledTimes(2);
      if (rotation.status === "retry_unknown") {
        fetch.mockImplementation(async (input) =>
          fromProvider({
            addresses: [{ address: String(input).includes("/7/") ? OTHER_ADDRESS : ADDRESS }],
          })
        );
        const retry = await request(
          `/provider-credentials/${result.providerCredential.id}/complete-rotation`,
          {}
        );
        expect((await retry.json()).data.rotation.status).toBe("success");
        expect(fetch).toHaveBeenCalledTimes(4);
      }
    }
  );

  it.each(secondaryFailures)(
    "keeps all wallets on the current credential when rollback's secondary vault is $name",
    async ({ httpStatus, rollbackStatus }) => {
      const fetch = selectedVaultResponses();
      const connected = await connectSelectedVaults();
      const response = await request(
        `/provider-credentials/${connected.providerCredential.id}/rotate`,
        {
          provider: "fireblocks",
          fields: { ...(await newRegistration()), apiKey: "replacement-key" },
        }
      );
      const rotated = (await response.json()).data;
      expect(rotated.rotation.status).toBe("success");
      const before = await attachedState(connected.connectionId);
      const originalRef = await credentialRef(connected.providerCredential.id);
      fetch.mockClear().mockImplementation(async (input, init) => {
        expect(new Headers(init?.headers).get("sdp-credential-ref")).toBe(originalRef);
        if (String(input).includes("/7/") && httpStatus !== 200)
          return fromProvider(null, { status: httpStatus });
        return fromProvider({ addresses: [{ address: ADDRESS }] });
      });
      const failed = await request(
        `/provider-credentials/${rotated.providerCredential.id}/rollback-rotation`,
        {}
      );
      expect(failed.status).toBe(rollbackStatus);
      expect(await attachedState(connected.connectionId)).toEqual(before);
      expect(fetch).toHaveBeenCalledTimes(2);
      fetch.mockClear().mockImplementation(async (input) =>
        fromProvider({
          addresses: [{ address: String(input).includes("/7/") ? OTHER_ADDRESS : ADDRESS }],
        })
      );
      const retry = await request(
        `/provider-credentials/${rotated.providerCredential.id}/rollback-rotation`,
        {}
      );
      expect(retry.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(await attachedState(connected.connectionId)).toEqual(
        before.map((row) => ({
          ...row,
          provider_credential_id: connected.providerCredential.id,
        }))
      );
    }
  );

  it.each([
    { action: "rotate", mutation: "address", attachedWallets: 2 },
    { action: "rollback", mutation: "address", attachedWallets: 2 },
    { action: "rotate", mutation: "new wallet", attachedWallets: 3 },
    { action: "rollback", mutation: "new wallet", attachedWallets: 3 },
  ])(
    "rejects $action when an attached $mutation changes during verification",
    async ({ action, mutation, attachedWallets }) => {
      const fetch = selectedVaultResponses();
      const connected = await connectSelectedVaults();
      const registration = await newRegistration();
      const replacement = {
        provider: "fireblocks",
        fields: { ...registration, apiKey: "replacement-key" },
      };
      let currentId = connected.providerCredential.id;
      if (action === "rollback") {
        const rotated = await request(`/provider-credentials/${currentId}/rotate`, replacement);
        const data = (await rotated.json()).data;
        expect(data.rotation.status).toBe("success");
        currentId = data.providerCredential.id;
      }
      fetch.mockClear().mockImplementation(async (input) => {
        if (String(input).includes("/7/")) {
          if (mutation === "address") {
            await getDb(env).execute(
              "UPDATE custody_wallets SET public_key = ? WHERE custody_connection_id = ? AND wallet_id = 'fb_7'",
              [ADDRESS, connected.connectionId]
            );
          } else {
            await seedByokCustodyWallet(getDb(env), {
              organizationId: ORGANIZATION_ID,
              projectId: PROJECT_ID,
              provider: "fireblocks",
              custodyConnectionId: connected.connectionId,
              walletId: "fb_8",
              publicKey: OTHER_ADDRESS,
            });
          }
          return fromProvider({ addresses: [{ address: OTHER_ADDRESS }] });
        }
        return fromProvider({ addresses: [{ address: ADDRESS }] });
      });
      const response = await request(
        `/provider-credentials/${currentId}/${action === "rollback" ? "rollback-rotation" : action}`,
        action === "rotate" ? replacement : {}
      );
      expect(response.status).toBe(409);
      const rows = await attachedState(connected.connectionId);
      expect(rows).toHaveLength(attachedWallets);
      expect(rows.every((row) => row.provider_credential_id === currentId)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it("imports selected vaults atomically with provider names and replays without extra provider reads", async () => {
    const fetch = selectedVaultResponses();
    const idempotencyKey = crypto.randomUUID();
    const payload = selectedPayload();
    const submitted = await request("/provider-credentials", payload, PROJECT_ID, idempotencyKey);
    expect(submitted.status).toBe(201);
    const { connectionId } = (await submitted.json()).data;
    const complete = await request(`/connections/${connectionId}/complete-installation`, {});
    expect((await complete.json()).data.completion.status).toBe("success");
    // The observation follows setup in the background; the periodic queue does the same work.
    await inSandboxScope(() => checkDueProviderPolicies(testEnv));
    expect(fetch).toHaveBeenCalledTimes(5);
    const wallets = await getDb(env).queryMany(
      "SELECT wallet_id, public_key, label, purpose FROM custody_wallets WHERE custody_connection_id = ? ORDER BY wallet_id",
      [connectionId]
    );
    expect(wallets).toEqual([
      { wallet_id: "fb_0", public_key: ADDRESS, label: "Treasury", purpose: "transfer" },
      { wallet_id: "fb_7", public_key: OTHER_ADDRESS, label: "Operations", purpose: "transfer" },
    ]);
    expect((await request(`/connections/${connectionId}/complete-installation`, {})).status).toBe(
      200
    );
    expect(
      (await request("/provider-credentials", payload, PROJECT_ID, idempotencyKey)).status
    ).toBe(201);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(
      (await request("/provider-credentials", selectedPayload(["0"]), PROJECT_ID, idempotencyKey))
        .status
    ).toBe(409);
    expect(
      required(
        await new CustodyRuntimeTargets(getDb(env), testEnv).resolve({
          kind: "wallet",
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          walletId: "fb_7",
        })
      ).kind
    ).toBe("connection");
  });

  it.each([403, 404])(
    "imports no wallets when a selected vault returns HTTP %s",
    async (status) => {
      selectedVaultResponses(status);
      const submitted = await request("/provider-credentials", selectedPayload());
      const { connectionId } = (await submitted.json()).data;
      const result = await request(`/connections/${connectionId}/complete-installation`, {});
      expect((await result.json()).data.completion).toMatchObject({
        status: "failed",
        code: "invalid_credentials",
      });
      expect(
        await getDb(env).queryMany(
          "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
          [connectionId]
        )
      ).toEqual([]);
      expect(
        await getDb(env).queryOne(
          "SELECT provider_account_fingerprint FROM custody_connections WHERE id = ?",
          [connectionId]
        )
      ).toEqual({ provider_account_fingerprint: null });
    }
  );

  it("rolls back every wallet when saving a later selected wallet fails", async () => {
    selectedVaultResponses();
    const submitted = await request("/provider-credentials", selectedPayload());
    const { connectionId } = (await submitted.json()).data;
    const db = getDb(env);
    await db.execute(
      "ALTER TABLE custody_wallets ADD CONSTRAINT sdp_test_fail_second_vault CHECK (wallet_id <> 'fb_7')"
    );
    try {
      const result = await request(`/connections/${connectionId}/complete-installation`, {});
      expect(result.status, await result.clone().text()).toBe(409);
      expect(
        await db.queryMany("SELECT id FROM custody_wallets WHERE custody_connection_id = ?", [
          connectionId,
        ])
      ).toEqual([]);
      expect(
        await db.queryOne("SELECT status FROM custody_connections WHERE id = ?", [connectionId])
      ).not.toEqual({ status: "active" });
    } finally {
      await db.execute("ALTER TABLE custody_wallets DROP CONSTRAINT sdp_test_fail_second_vault");
    }
    // After the unresolved persistence lease expires, completion can safely reconcile.
    await db.execute("UPDATE custody_connections SET last_check_at = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60_000).toISOString(),
      connectionId,
    ]);
    const retry = await request(`/connections/${connectionId}/complete-installation`, {});
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect((await retry.json()).data.completion.status).toBe("success");
    expect(
      await db.queryMany(
        "SELECT wallet_id FROM custody_wallets WHERE custody_connection_id = ? ORDER BY wallet_id",
        [connectionId]
      )
    ).toEqual([{ wallet_id: "fb_0" }, { wallet_id: "fb_7" }]);
  });

  it("refuses a vault already attached through another connection", async () => {
    selectedVaultResponses();
    await connect();
    body.fields.signingKeyId = (await newRegistration()).signingKeyId;
    const submitted = await request("/provider-credentials", selectedPayload(["7", "0"]));
    expect(submitted.status).toBe(201);
    const { connectionId } = (await submitted.json()).data;
    const completed = await request(`/connections/${connectionId}/complete-installation`, {});
    expect(completed.status, await completed.clone().text()).toBe(409);
    expect(
      await getDb(env).queryOne(
        "SELECT status, last_check_failure_code FROM custody_connections WHERE id = ?",
        [connectionId]
      )
    ).toEqual({
      status: "failed",
      last_check_failure_code: "provider_account_already_connected",
    });
    expect(
      await getDb(env).queryMany("SELECT id FROM custody_wallets WHERE custody_connection_id = ?", [
        connectionId,
      ])
    ).toEqual([]);
  });

  it("rejects duplicate, oversized and mismatched selections before storing credentials", async () => {
    const fetch = providerResponse();
    for (const ids of [["0", "0"], Array.from({ length: 21 }, (_, i) => String(i))]) {
      expect((await request("/provider-credentials", selectedPayload(ids))).status).toBe(400);
    }
    expect(
      (
        await request("/provider-credentials", {
          ...selectedPayload(),
          fireblocksVaultAccountIds: ["7"],
        })
      ).status
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("manual Fireblocks signing-proposal cancellation", () => {
  const signed: Proposal = {
    phase: "signed",
    providerId: "proposal-1",
    providerStatus: "SIGNED",
    signature: signatureBytes(new Uint8Array(64)),
  };

  const signingProposals = () =>
    new FireblocksProposalsRepository(getDb(env), {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
    });
  const reconcile = () =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      reconcileFireblocksProposals(testEnv)
    );
  function sent(fetch: ReturnType<typeof providerResponse>) {
    return fetch.mock.calls.map(([url, init]) => [init?.method, fireblocksPath(url)]);
  }
  /** A dashboard status read's poll lease, still held when the reconciler runs. */
  async function holdPollLease(id: string) {
    expect(await signingProposals().claimPoll(id)).toBe(true);
  }
  /** Fireblocks' answer about the sign-only request SDP recorded as `id` on vault 0. */
  function signingAnswer(id: string, status: string) {
    return {
      id: "proposal-1",
      externalTxId: id,
      operation: "PROGRAM_CALL",
      assetId: "SOL_TEST",
      source: { type: "VAULT_ACCOUNT", id: "0" },
      status,
    };
  }

  async function tracked() {
    const fetch = providerResponse();
    const connection = await connect();
    const binding = await getDb(env).queryOne<{
      provider_account_fingerprint: string;
      wallet_id: string;
    }>(
      `SELECT c.provider_account_fingerprint, w.id AS wallet_id FROM custody_connections c
       JOIN custody_wallets w ON w.custody_connection_id = c.id WHERE c.id = ?`,
      [connection.connectionId]
    );
    if (!binding) throw new Error("Expected Fireblocks wallet");
    const tracking = trackFireblocksProposals(
      getDb(env),
      { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID },
      {
        connectionId: connection.connectionId,
        walletId: "fb_0",
        sourceAddress: ADDRESS,
        accountFingerprint: binding.provider_account_fingerprint,
        movement: "custody.signer_check",
        signingTimeoutMs: 75_000,
      }
    );
    const id = await inSandboxScope(() => tracking.create());
    await tracking.observe(id, {
      phase: "pending",
      providerId: "proposal-1",
      providerStatus: "PENDING_AUTHORIZATION",
    });
    let status = "PENDING_AUTHORIZATION";
    fetch.mockReset().mockImplementation(async (url, init) => {
      if (String(url).endsWith("/cancel") && init?.method === "POST") {
        status = "CANCELLED";
        return fromProvider({ success: true });
      }
      return fromProvider(signingAnswer(id, status));
    });
    return {
      id,
      walletId: binding.wallet_id,
      connectionId: connection.connectionId,
      fetch,
      tracking,
    };
  }

  it("lists and cancels an exact project proposal, replaying without another provider POST", async () => {
    const fixture = await tracked();
    const listed = await request(`/fireblocks/proposals?walletId=${fixture.walletId}&kind=signing`);
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect((await listed.json()).data.proposals).toMatchObject([
      { id: fixture.id, canCancel: true },
    ]);
    const key = crypto.randomUUID();
    const path = `/fireblocks/proposals/signing/${fixture.id}/cancel`;
    const response = await request(path, {}, PROJECT_ID, key);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data).toMatchObject({
      acknowledged: true,
      proposal: { status: "CANCELLED", canCancel: false },
    });
    expect((await request(path, {}, PROJECT_ID, key)).status).toBe(200);
    expect(fixture.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    const audits = await getDb(env).queryMany<{ action: string }>(
      "SELECT action FROM audit_logs WHERE resource_id = ? AND action = 'revoke'",
      [fixture.id]
    );
    expect(audits.length).toBeGreaterThan(0);
    await getDb(env).execute(
      "UPDATE organization_members SET role = 'viewer' WHERE organization_id = ? AND user_id = ?",
      [ORGANIZATION_ID, USER_ID]
    );
    fixture.fetch.mockClear();
    expect((await request(path, {}, PROJECT_ID, key)).status).toBe(403);
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["while no status read holds its poll lease", false],
    ["while a status read holds its poll lease", true],
  ])(
    "reconciles an expired sign-only request with one read and a cancellation of the provider id it holds %s",
    async (_case, leaseHeld) => {
      const fixture = await tracked();
      await getDb(env).execute("UPDATE custody_proposals SET signing_deadline = ? WHERE id = ?", [
        new Date(Date.now() - 1).toISOString(),
        fixture.id,
      ]);
      if (leaseHeld) await holdPollLease(fixture.id);
      await reconcile();
      expect(sent(fixture.fetch)).toEqual([
        ["GET", `/v1/transactions/external_tx_id/${fixture.id}`],
        ["POST", "/v1/transactions/proposal-1/cancel"],
      ]);
      expect(
        await getDb(env).queryOne(
          "SELECT provider_phase, authorization_state, refusal_reason, payment_transfer_id FROM custody_proposals WHERE id = ?",
          [fixture.id]
        )
      ).toMatchObject({
        provider_phase: "pending",
        authorization_state: "cancel_acknowledged",
        refusal_reason: "deadline_elapsed",
        payment_transfer_id: null,
      });
      // A signature that arrives after the reconciler stopped the request is not delivered.
      expect(await fixture.tracking.observe(fixture.id, signed)).toBe(false);
    }
  );

  it("leaves a request with no cancellation due unread while a status read holds its poll lease", async () => {
    const fixture = await tracked();
    await holdPollLease(fixture.id);
    const log = vi.spyOn(events, "logEvent");
    await reconcile();
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenLastCalledWith(
      "info",
      expect.objectContaining({
        event: "sdp_api_fireblocks_reconciliation_tick",
        polled: 0,
        skipped: 1,
        failed: 0,
      })
    );
  });

  it("keeps a request's acknowledged withdrawal without another reconciler cancellation", async () => {
    const fixture = await tracked();
    const attempt = required(
      await fixture.tracking.claimWithdrawal(fixture.id, {
        providerId: "proposal-1",
        providerStatus: "PENDING_AUTHORIZATION",
      })
    );
    await fixture.tracking.recordWithdrawal(fixture.id, attempt, "cancel_accepted");
    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      reconcileFireblocksProposals(testEnv)
    );
    expect(fixture.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(
      await getDb(env).queryOne("SELECT authorization_state FROM custody_proposals WHERE id = ?", [
        fixture.id,
      ])
    ).toEqual({ authorization_state: "cancel_acknowledged" });
  });

  it("preserves an accepted signature when an older poll or cancellation arrives later", async () => {
    const fixture = await tracked();
    await fixture.tracking.observe(fixture.id, signed);
    await fixture.tracking.observe(fixture.id, {
      phase: "pending",
      providerId: "proposal-1",
      providerStatus: "PENDING_AUTHORIZATION",
    });
    const response = await request(`/fireblocks/proposals/signing/${fixture.id}/cancel`, {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data).toMatchObject({
      acknowledged: false,
      proposal: { status: "SIGNED", canCancel: false, cancellationRequestedAt: null },
    });
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("records a signing proposal's status from the provider's answer and hands the reconciler no signature", async () => {
    const fixture = await tracked();
    fixture.fetch.mockResolvedValue(
      fromProvider({
        ...signingAnswer(fixture.id, "SIGNED"),
        signedMessages: [{ signature: { fullSig: "ab".repeat(64) } }],
      })
    );
    const repo = signingProposals();
    const status = await inSandboxScope(async () =>
      readFireblocksSigningProposal(testEnv, repo, await repo.require(fixture.id))
    );
    expect(status).toStrictEqual({
      providerId: "proposal-1",
      phase: "signed",
      providerStatus: "SIGNED",
    });
    expect((await repo.require(fixture.id)).state).toMatchObject({
      providerPhase: "signed",
      providerTransactionId: "proposal-1",
      providerStatus: "SIGNED",
    });
    expect(sent(fixture.fetch)).toEqual([["GET", `/v1/transactions/external_tx_id/${fixture.id}`]]);
  });

  it.each([
    ["another vault", { source: { type: "VAULT_ACCOUNT", id: "other-vault" } }, false],
    ["a transfer", { operation: "TRANSFER" }, false],
    ["another transaction while a status read holds the poll lease", { id: "proposal-2" }, true],
  ])(
    "records and cancels nothing when Fireblocks answers about %s",
    async (_case, patch, leaseHeld) => {
      const fixture = await tracked();
      await getDb(env).execute("UPDATE custody_proposals SET signing_deadline = ? WHERE id = ?", [
        new Date(Date.now() - 1).toISOString(),
        fixture.id,
      ]);
      const repo = signingProposals();
      // The elapsed deadline is recorded first, so a matching read would be followed by a cancellation.
      await repo.expire(fixture.id);
      const before = (await repo.require(fixture.id)).state;
      if (leaseHeld) await holdPollLease(fixture.id);
      fixture.fetch.mockResolvedValue(
        fromProvider({ ...signingAnswer(fixture.id, "PENDING_AUTHORIZATION"), ...patch })
      );
      await expect(reconcile()).rejects.toThrow("Fireblocks proposal reconciliation failed");
      expect((await repo.require(fixture.id)).state).toEqual(before);
      expect(sent(fixture.fetch)).toEqual([
        ["GET", `/v1/transactions/external_tx_id/${fixture.id}`],
      ]);
    }
  );

  it("keeps cleanup available after connection execution is disabled", async () => {
    const fixture = await tracked();
    await getDb(env).execute(
      "UPDATE custody_connections SET status = 'failed', activated_at = NULL, last_check_status = 'failed' WHERE id = ?",
      [fixture.connectionId]
    );
    const response = await request(`/fireblocks/proposals/signing/${fixture.id}/cancel`, {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data.proposal.status).toBe("CANCELLED");
  });

  it("refuses another project's proposal before any provider access", async () => {
    const fixture = await tracked();
    const response = await request(
      `/fireblocks/proposals/signing/${fixture.id}/cancel`,
      {},
      `${PROJECT_ID}_production`
    );
    expect(response.status).toBe(404);
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("never cancels a provider response with a different vault", async () => {
    const fixture = await tracked();
    fixture.fetch.mockResolvedValue(
      fromProvider({
        ...signingAnswer(fixture.id, "PENDING_AUTHORIZATION"),
        source: { type: "VAULT_ACCOUNT", id: "other-vault" },
      })
    );
    const response = await request(`/fireblocks/proposals/signing/${fixture.id}/cancel`, {});
    expect(response.status).toBe(409);
    expect((await response.json()).error).toEqual({
      code: "CONFLICT",
      message: "Fireblocks proposal identity changed",
    });
    expect(fixture.fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("discards a late signature when cancellation is requested but not acknowledged", async () => {
    const fixture = await tracked();
    const original = required(fixture.fetch.getMockImplementation());
    fixture.fetch.mockImplementation(async (url, init) =>
      String(url).endsWith("/cancel") ? fromProvider({ success: false }) : original(url, init)
    );
    const response = await request(`/fireblocks/proposals/signing/${fixture.id}/cancel`, {});
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data).toMatchObject({
      acknowledged: false,
      proposal: { status: "PENDING_AUTHORIZATION" },
    });
    expect(await fixture.tracking.observe(fixture.id, signed)).toBe(false);
  });
});
