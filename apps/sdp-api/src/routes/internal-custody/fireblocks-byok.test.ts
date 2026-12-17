import type { Proposal } from "@sdp/custody/outcome";
import { runInClusterScope } from "@sdp/rpc/scope";
import { FIREBLOCKS_CSR_STATUSES } from "@sdp/types/custody";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { FireblocksCsrRepository } from "@/db/repositories/fireblocks-csr.repository";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import * as events from "@/runtime/money-path-events";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { readFireblocksSigningProposal } from "@/services/custody/fireblocks-proposal-reconciliation";
import { trackFireblocksProposals } from "@/services/custody/fireblocks-proposal-tracking";
import { eraseExpiredFireblocksCsrs } from "@/services/custody/fireblocks-registration.service";
import { checkDueProviderPolicies } from "@/services/custody/provider-policy";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { scanGcpCredentialContainers } from "@/services/jobs/provider-credential-container-cleanup";
import { reconcileFireblocksProposals } from "@/services/jobs/reconcile-fireblocks-proposals";
import { ProviderCredentialSecretCleanupStore } from "@/services/stores/provider-credential-secret-cleanup.store";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { seedByokCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import {
  credentialRef,
  FIREBLOCKS_BYOK_ADMIN,
  fireblocksByokDashboard,
  fireblocksByokEnv,
  fireblocksPath,
} from "@/test/helpers/fireblocks-byok";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { required } from "@/test/helpers/required";
import { fromProvider, safeProxyBase, safeProxyRequest } from "@/test/helpers/safe-proxy";
import type { stubSafeProxyCredentials } from "@/test/helpers/safe-proxy-credentials";
import { clearKVStores } from "@/test/mocks/kv";

const {
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  userId: USER_ID,
} = FIREBLOCKS_BYOK_ADMIN;
const ADDRESS = syntheticAddress(1);
const OTHER_ADDRESS = syntheticAddress(2);
const testEnv = fireblocksByokEnv();
const dashboard = fireblocksByokDashboard(testEnv);
const { fields, body, request, projectRequest, connect, newRegistration } = dashboard;
let safeProxy: ReturnType<typeof stubSafeProxyCredentials>;

const csrKeySchema = z.object({ provider_credential_id: z.string(), key_version_ref: z.string() });
const csrStatusSchema = z.object({ id: z.string(), status: z.enum(FIREBLOCKS_CSR_STATUSES) });
const csrRowSchema = z.object({
  status: z.enum(FIREBLOCKS_CSR_STATUSES),
  csr_pem: z.string().nullable(),
  key_version_ref: z.string().nullable(),
});
const INCOMPLETE_CSR =
  "This Idempotency-Key belongs to a CSR request that did not complete; retry with a new key";

const secretOf = (providerCredentialId: string) =>
  `projects/sdp-test/secrets/sdp-provider-credentials-${providerCredentialId}`;
const credentialOf = (secretRef: string) => secretRef.slice(secretOf("").length);
const lastGeneratedSecret = () => required(safeProxy.spies.generate.mock.calls.at(-1))[1];

async function csrOfSecret(secretRef: string) {
  return csrRowSchema.parse(
    await getDb(env).queryOne(
      "SELECT status, csr_pem, key_version_ref FROM fireblocks_csr_requests WHERE provider_credential_id = ?",
      [credentialOf(secretRef)]
    )
  );
}

async function reserveCsr() {
  const id = `fbcsr_${crypto.randomUUID()}`;
  return required(
    await new FireblocksCsrRepository(getDb(env)).reserve(
      { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID },
      {
        id,
        idempotencyKey: id,
        providerCredentialId: `pcred_${crypto.randomUUID()}`,
        userId: USER_ID,
      }
    )
  );
}

async function csrKey(signingKeyId: string) {
  return csrKeySchema.parse(
    await getDb(env).queryOne(
      "SELECT provider_credential_id, key_version_ref FROM fireblocks_csr_requests WHERE id = ?",
      [signingKeyId]
    )
  );
}

async function csrStatuses(ids: string[]) {
  const rows = z
    .array(csrStatusSchema)
    .parse(
      await getDb(env).queryMany(
        "SELECT id, status FROM fireblocks_csr_requests WHERE id = ANY(?::text[])",
        [ids]
      )
    );
  return Object.fromEntries(rows.map(({ id, status }) => [id, status]));
}

async function insertCsr(csr: { id: string; key: string; providerCredentialId: string }) {
  await getDb(env).execute(
    `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, provider_credential_id,
        key_version_ref, created_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2999-01-01T00:00:00.000Z')`,
    [
      csr.id,
      ORGANIZATION_ID,
      PROJECT_ID,
      csr.key,
      `competing-csr-${csr.id}`,
      csr.providerCredentialId,
      `${secretOf(csr.providerCredentialId)}/versions/1`,
      USER_ID,
    ]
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

beforeEach(async () => {
  testEnv.SDP_RELEASE_CHANNEL = "experimental";
  safeProxy = await dashboard.start();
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
       WHERE organization_id = ? AND project_id = ? AND provider_credential_id IS NOT NULL`,
        [ORGANIZATION_ID, PROJECT_ID]
      );
    const beforeCsrs = await pendingCsrs();
    expect(beforeCsrs?.count).toBeGreaterThan(0);
    const before = await getDb(env).queryMany(
      "SELECT id, status FROM provider_credentials WHERE organization_id = ? ORDER BY id",
      [ORGANIZATION_ID]
    );
    const writes = safeProxy.writes.length;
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
    expect(safeProxy.writes).toHaveLength(writes);
  });

  it("attaches the vault with one read under the stored credential, checks its policy and replays completion", async () => {
    const fetch = providerResponse();
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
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
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => fromProvider({ data: [] }));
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
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
    const registration = await newRegistration(PROJECT_ID);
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
    expect(safeProxy.writes.map(({ operation }) => operation)).toEqual([
      "generate",
      "join",
      "generate",
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rotates to a new API key on the same vault, since Fireblocks never compares credential fingerprints, and rolls back", async () => {
    const fetch = providerResponse();
    const connected = await connect(PROJECT_ID);
    fetch.mockImplementation(async () => fromProvider({ addresses: [{ address: OTHER_ADDRESS }] }));
    const rejected = await request(
      `/provider-credentials/${connected.providerCredential.id}/rotate`,
      {
        provider: "fireblocks",
        fields: { ...(await newRegistration(PROJECT_ID)), apiKey: "foreign-key" },
      }
    );
    // The vault's address binds the account: a credential that reads another address is refused.
    expect((await rejected.json()).data.rotation).toEqual({
      status: "failed",
      code: "provider_account_mismatch",
    });
    fetch.mockImplementation(async () => fromProvider({ addresses: [{ address: ADDRESS }] }));
    const replacement = await newRegistration(PROJECT_ID);
    const rotated = await request(
      `/provider-credentials/${connected.providerCredential.id}/rotate`,
      { provider: "fireblocks", fields: { ...replacement, apiKey: "replacement-key" } }
    );
    const rotation = (await rotated.json()).data;
    expect(rotation.rotation.status).toBe("success");
    expect(rotation.providerCredential.provider).toBe("fireblocks");
    const candidateId = (await csrKey(replacement.signingKeyId)).provider_credential_id;
    expect(rotation.providerCredential.id).toBe(candidateId);
    expect(
      await getDb(env).queryOne(
        "SELECT secret_version_ref, secret_next_scan_at IS NOT NULL AS owns_container FROM provider_credentials WHERE id = ?",
        [candidateId]
      )
    ).toEqual({ secret_version_ref: `${secretOf(candidateId)}/versions/2`, owns_container: true });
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

  it("resolves only the owned async wallet and refuses a sync signer without calling Fireblocks", async () => {
    const fetch = providerResponse();
    const connected = await connect(PROJECT_ID);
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
      const ref = {
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: wallet.id,
      };
      const handle = await resolver.asyncTransactionHandle<"earn">(ref, "earn.withdraw");
      expect(handle?.address).toBe(ADDRESS);
      await expect(resolver.signer<"earn">(ref, "earn.withdraw")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "async_custody_required" },
      });
      await expect(
        resolver.signer<"earn">(
          {
            organizationId: ORGANIZATION_ID,
            projectId: `${PROJECT_ID}_production`,
            custodyWalletId: wallet.id,
          },
          "earn.withdraw"
        )
      ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
  it("recovers the original Earn approval after runtime withdrawal without admitting new proposals", async () => {
    const fetch = providerResponse();
    const connected = await connect(PROJECT_ID);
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
    const connected = await connect(PROJECT_ID);
    fetch.mockReset();
    fetch
      .mockResolvedValueOnce(fromProvider({ id: "42" }))
      .mockResolvedValueOnce(fromProvider({}))
      .mockResolvedValueOnce(fromProvider({ addresses: [{ address: OTHER_ADDRESS }] }));
    const resolver = new CustodyRuntimeTargets(getDb(env), testEnv);
    const wallet = await inSandboxScope(() =>
      resolver.createConnectionWallet({
        auditContext: dashboard.lastContext(),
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

  it("registers the CSR's credential in its own container, joining the API key to the CSR's key while the row is reserved, then archives the CSR", async () => {
    providerResponse();
    const csr = await csrKey(fields.signingKeyId);
    const secretRef = secretOf(csr.provider_credential_id);
    const join = required(safeProxy.spies.join.getMockImplementation());
    safeProxy.spies.join.mockImplementationOnce(async (...args) => {
      expect(
        await getDb(env).queryOne(
          "SELECT id, status, secret_next_scan_at IS NOT NULL AS owns_container FROM provider_credentials WHERE organization_id = ?",
          [ORGANIZATION_ID]
        )
      ).toEqual({ id: csr.provider_credential_id, status: "creating", owns_container: true });
      return join(...args);
    });

    const connected = await connect(PROJECT_ID);

    expect(connected.providerCredential.id).toBe(csr.provider_credential_id);
    expect(csr.key_version_ref).toBe(`${secretRef}/versions/1`);
    expect(safeProxy.writes.at(-1)).toEqual({
      operation: "join",
      ref: `${secretRef}/versions/2`,
      keyVersionRef: `${secretRef}/versions/1`,
      apiKey: fields.apiKey,
    });
    expect(await credentialRef(connected.providerCredential.id)).toBe(`${secretRef}/versions/2`);
    const cleanup = new ProviderCredentialSecretCleanupStore(getDb(env));
    expect(await cleanup.listDueContainers(new Date(Date.now() + 60_000), 10)).toEqual([
      expect.objectContaining({ id: connected.providerCredential.id }),
    ]);
    expect(await csrStatuses([fields.signingKeyId])).toEqual({
      [fields.signingKeyId]: "archived",
    });
    const now = new Date(Date.now() + 60_000);
    expect((await scanGcpCredentialContainers(testEnv, { now })).cleaned).toBe(1);
    expect(safeProxy.destroyed).toEqual([csr.key_version_ref]);
    expect(safeProxy.liveVersions(secretRef)).toEqual([`${secretRef}/versions/2`]);
    expect(await cleanup.listDueContainers(new Date(now.getTime() + 300_000), 10)).toEqual([]);
    expect(safeProxy.spies.list).not.toHaveBeenCalled();
  });
});

describe("Fireblocks CSR security", () => {
  it("keeps repository reads, claims and retirement bound to the CSR's project and tenant", async () => {
    providerResponse();
    const { signingKeyId } = await newRegistration(PROJECT_ID);
    const repo = new FireblocksCsrRepository(getDb(env));
    const scope = { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID };
    const others = [
      { ...scope, projectId: `${PROJECT_ID}_production` },
      { ...scope, organizationId: "org_another" },
    ];
    const original = await repo.getForDiscovery(scope, signingKeyId);
    expect(original).not.toBeNull();
    for (const other of others) {
      expect(await repo.getForDiscovery(other, signingKeyId)).toBeNull();
      expect(await repo.claimForRegistration(other, signingKeyId, "another-request")).toBeNull();
    }
    expect(await repo.claimForRegistration(scope, signingKeyId, "owner-request")).toEqual(original);
    expect(await repo.claimForRegistration(scope, signingKeyId, "other-request")).toBeNull();
    expect(await repo.claimForRegistration(scope, signingKeyId, "owner-request")).toEqual(original);
    expect(await repo.getForDiscovery(scope, signingKeyId)).toBeNull();

    const connected = await connect(PROJECT_ID);
    await getDb(env).execute("UPDATE fireblocks_csr_requests SET status = 'active' WHERE id = ?", [
      fields.signingKeyId,
    ]);
    for (const other of others) {
      await repo.retire(other, fields.signingKeyId, connected.providerCredential.id);
    }
    await repo.retire(scope, signingKeyId, connected.providerCredential.id);
    expect(await csrStatuses([fields.signingKeyId, signingKeyId])).toEqual({
      [fields.signingKeyId]: "active",
      [signingKeyId]: "active",
    });
    await repo.retire(scope, fields.signingKeyId, connected.providerCredential.id);
    expect(await csrStatuses([fields.signingKeyId])).toEqual({
      [fields.signingKeyId]: "archived",
    });
  });

  it("returns Safe Proxy's CSR, keeps only its key's version on the row, and isolates projects and tenants", async () => {
    const response = await request("/fireblocks/csr");
    const { data } = await response.json();
    expect(Object.keys(data.csr).sort()).toEqual(["csrPem", "expiresAt", "id"]);
    expect(data.csr.id).toBe(fields.signingKeyId);
    const csr = await csrKey(fields.signingKeyId);
    expect(safeProxy.writes).toEqual([
      {
        operation: "generate",
        ref: `${secretOf(csr.provider_credential_id)}/versions/1`,
        csrPem: data.csr.csrPem,
      },
    ]);
    expect(csr.key_version_ref).toBe(`${secretOf(csr.provider_credential_id)}/versions/1`);
    expect(
      (
        await (
          await projectRequest(
            "/fireblocks/csr",
            undefined,
            `${PROJECT_ID}_production`,
            crypto.randomUUID()
          )
        ).json()
      ).data.csr
    ).toBeNull();
    expect(
      (
        await projectRequest(
          "/provider-credentials",
          body,
          `${PROJECT_ID}_production`,
          crypto.randomUUID()
        )
      ).status
    ).toBe(404);
    const hidden = await runWithTenantDatabaseIdentity({ organizationId: "org_another" }, () =>
      getDb(env).queryMany("SELECT * FROM fireblocks_csr_requests")
    );
    expect(hidden).toEqual([]);
  });

  it("deduplicates concurrent CSR generation and preserves submission replay after key retirement", async () => {
    const key = crypto.randomUUID();
    const responses = await Promise.all([
      projectRequest("/fireblocks/csr", {}, PROJECT_ID, key),
      projectRequest("/fireblocks/csr", {}, PROJECT_ID, key),
    ]);
    const successful = responses.find((response) => response.status === 201);
    if (!successful) throw new Error("Expected a successful CSR request");
    for (const response of responses) {
      if (response.status === 409) {
        expect((await response.json()).error.code).toBe("IDEMPOTENCY_KEY_IN_FLIGHT");
      } else expect(response.status).toBe(201);
    }
    const first = (await successful.json()).data.csr;
    const csrReplay = await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key);
    expect(csrReplay.status).toBe(201);
    expect((await csrReplay.json()).data.csr).toEqual(first);
    expect(first.id).not.toBe(fields.signingKeyId);
    const previous = (await (await request("/fireblocks/csr", undefined)).json()).data.csr;
    expect(previous.id).toBe(first.id);
    const payload = { ...body, fields: { ...body.fields, signingKeyId: first.id } };
    const submissionKey = crypto.randomUUID();
    const submitted = await projectRequest(
      "/provider-credentials",
      payload,
      PROJECT_ID,
      submissionKey
    );
    expect(submitted.status).toBe(201);
    const submittedData = (await submitted.json()).data;
    const replay = await projectRequest(
      "/provider-credentials",
      payload,
      PROJECT_ID,
      submissionKey
    );
    expect(replay.status).toBe(201);
    expect((await replay.json()).data.providerCredential.id).toBe(
      submittedData.providerCredential.id
    );
    expect(
      (
        await projectRequest(
          "/provider-credentials",
          { ...payload, fields: { ...payload.fields, apiKey: "changed" } },
          PROJECT_ID,
          submissionKey
        )
      ).status
    ).toBe(409);
  });

  it("refuses a registration expired by its offset-adjusted instant", async () => {
    // The local time at +01:00 is ahead of now, while the actual deadline has passed.
    const expired = new Date(Date.now() + 45 * 60_000).toISOString().replace("Z", "+01:00");
    await getDb(env).execute("UPDATE fireblocks_csr_requests SET expires_at = ? WHERE id = ?", [
      expired,
      fields.signingKeyId,
    ]);
    expect((await (await request("/fireblocks/csr")).json()).data.csr).toBeNull();
    expect((await request("/provider-credentials", body)).status).toBe(404);
  });

  it("reserves a generating row naming the key's credential before Safe Proxy generates it, and a same-key retry after an unanswered generate activates it with the same key and CSR", async () => {
    await clearKVStores(env);
    const generate = required(safeProxy.spies.generate.getMockImplementation());
    safeProxy.spies.generate.mockImplementationOnce(async (callEnv, secretRef) => {
      expect(await csrOfSecret(secretRef)).toEqual({
        status: "generating",
        csr_pem: null,
        key_version_ref: null,
      });
      await generate(callEnv, secretRef);
      throw new CredentialSecretStoreError("Safe Proxy did not answer", "UPSTREAM_ERROR");
    });
    const key = crypto.randomUUID();

    expect((await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key)).status).toBe(503);
    const secretRef = lastGeneratedSecret();
    expect((await csrOfSecret(secretRef)).status).toBe("generating");
    const retried = await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key);

    expect(retried.status).toBe(201);
    const { csrPem } = (await retried.json()).data.csr;
    expect(safeProxy.writes.slice(1)).toEqual([
      { operation: "generate", ref: `${secretRef}/versions/1`, csrPem },
    ]);
    expect(await csrOfSecret(secretRef)).toEqual({
      status: "active",
      csr_pem: csrPem,
      key_version_ref: `${secretRef}/versions/1`,
    });
  });

  it("answers a same-key CSR another attempt activated meanwhile with that attempt's CSR, auditing the replay", async () => {
    await clearKVStores(env);
    const generate = required(safeProxy.spies.generate.getMockImplementation());
    safeProxy.spies.generate.mockImplementationOnce(async (callEnv, secretRef) => {
      const generated = await generate(callEnv, secretRef);
      await getDb(env).execute(
        "UPDATE fireblocks_csr_requests SET status = 'active', csr_pem = 'competing-csr', key_version_ref = ? WHERE provider_credential_id = ?",
        [generated.ref, credentialOf(secretRef)]
      );
      return generated;
    });

    const response = await request("/fireblocks/csr", {});

    expect(response.status).toBe(201);
    expect((await response.json()).data.csr.csrPem).toBe("competing-csr");
    expect(
      await getDb(env).queryMany(
        "SELECT status FROM audit_logs WHERE organization_id = ? AND metadata::jsonb ->> 'event' = 'fireblocks_csr_generation_replayed'",
        [ORGANIZATION_ID]
      )
    ).toEqual([{ status: "success" }]);
  });

  it("refuses a CSR once five are open, one of them still generating, before reserving a row or generating a key", async () => {
    await clearKVStores(env);
    for (const index of [1, 2, 3]) {
      await insertCsr({
        id: `fbcsr_pending_${index}`,
        key: `pending-${index}`,
        providerCredentialId: `pcred_${crypto.randomUUID()}`,
      });
    }
    await reserveCsr();

    const atCap = await request("/fireblocks/csr", {});

    expect(atCap.status).toBe(409);
    expect((await atCap.json()).error.message).toBe(
      "Finish an existing Fireblocks registration before generating another CSR"
    );
    expect(safeProxy.spies.generate).toHaveBeenCalledTimes(1);
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS count FROM fireblocks_csr_requests")
    ).toEqual({ count: 5 });
  });

  it("archives a CSR whose key Safe Proxy already holds once its stored versions are destroyed, and answers it and a same-key retry with 409", async () => {
    await clearKVStores(env);
    const generate = required(safeProxy.spies.generate.getMockImplementation());
    safeProxy.spies.generate.mockImplementationOnce(async (callEnv, secretRef) => {
      await generate(callEnv, secretRef);
      throw new CredentialSecretStoreError(
        "Safe Proxy already holds this credential",
        "SECRET_EXISTS"
      );
    });
    const key = crypto.randomUUID();

    const refused = await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key);
    const retried = await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key);

    for (const response of [refused, retried]) {
      expect(response.status).toBe(409);
      expect((await response.json()).error.message).toBe(INCOMPLETE_CSR);
    }
    const secretRef = lastGeneratedSecret();
    expect(safeProxy.destroyed).toEqual([`${secretRef}/versions/1`]);
    expect(await csrOfSecret(secretRef)).toEqual({
      status: "archived",
      csr_pem: null,
      key_version_ref: null,
    });
  });

  it("leaves a CSR whose key Safe Proxy already holds open when destroying its versions fails, so expiry cleanup destroys them", async () => {
    await clearKVStores(env);
    const generate = required(safeProxy.spies.generate.getMockImplementation());
    safeProxy.spies.generate.mockImplementationOnce(async (callEnv, secretRef) => {
      await generate(callEnv, secretRef);
      throw new CredentialSecretStoreError(
        "Safe Proxy already holds this credential",
        "SECRET_EXISTS"
      );
    });
    safeProxy.spies.destroy.mockRejectedValueOnce(
      new CredentialSecretStoreError("Safe Proxy did not answer", "UPSTREAM_ERROR")
    );

    expect(
      (await projectRequest("/fireblocks/csr", {}, PROJECT_ID, crypto.randomUUID())).status
    ).toBe(503);
    const secretRef = lastGeneratedSecret();
    expect((await csrOfSecret(secretRef)).status).toBe("generating");
    await getDb(env).execute(
      "UPDATE fireblocks_csr_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE provider_credential_id = ?",
      [credentialOf(secretRef)]
    );
    await eraseExpiredFireblocksCsrs(testEnv, { deadlineMs: performance.now() + 60_000 });
    expect(safeProxy.destroyed).toEqual([`${secretRef}/versions/1`]);
    expect((await csrOfSecret(secretRef)).status).toBe("archived");
  });

  it("answers an expired generating CSR with 409 without generating, and erasing it destroys its key and archives it", async () => {
    await clearKVStores(env);
    const generate = required(safeProxy.spies.generate.getMockImplementation());
    safeProxy.spies.generate.mockImplementationOnce(async (callEnv, secretRef) => {
      await generate(callEnv, secretRef);
      throw new CredentialSecretStoreError("Safe Proxy did not answer", "UPSTREAM_ERROR");
    });
    const key = crypto.randomUUID();
    expect((await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key)).status).toBe(503);
    const secretRef = lastGeneratedSecret();
    await getDb(env).execute(
      "UPDATE fireblocks_csr_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE provider_credential_id = ?",
      [credentialOf(secretRef)]
    );

    const expired = await projectRequest("/fireblocks/csr", {}, PROJECT_ID, key);

    expect(expired.status).toBe(409);
    expect((await expired.json()).error.message).toBe(INCOMPLETE_CSR);
    expect(safeProxy.spies.generate).toHaveBeenCalledTimes(2);
    await eraseExpiredFireblocksCsrs(testEnv, { deadlineMs: performance.now() + 60_000 });
    expect(safeProxy.destroyed).toEqual([`${secretRef}/versions/1`]);
    expect((await csrOfSecret(secretRef)).status).toBe("archived");
  });

  it("answers registration and discovery naming a CSR still generating as not found, before any provider call", async () => {
    const fetch = providerResponse();
    const { id: signingKeyId } = await reserveCsr();

    expect(
      (await request("/fireblocks/vaults/discover", { apiKey: fields.apiKey, signingKeyId })).status
    ).toBe(404);
    expect(
      (
        await request("/provider-credentials", {
          ...body,
          fields: { ...body.fields, signingKeyId },
        })
      ).status
    ).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
    expect(safeProxy.spies.join).not.toHaveBeenCalled();
  });

  it("erases CSRs expired over an hour ago: destroys every live version of an unused key, archives a registered one without a destroy, and leaves a recent one", async () => {
    await clearKVStores(env);
    providerResponse();
    await connect(PROJECT_ID);
    const unused = (await newRegistration(PROJECT_ID)).signingKeyId;
    const recent = (await newRegistration(PROJECT_ID)).signingKeyId;
    const unreadable = (await newRegistration(PROJECT_ID)).signingKeyId;
    const unusedSecret = secretOf((await csrKey(unused)).provider_credential_id);
    safeProxy.seedVersion(unusedSecret);
    const db = getDb(env);
    await db.execute(
      "UPDATE fireblocks_csr_requests SET status = 'active', expires_at = ? WHERE id = ?",
      ["2020-01-01 01:00:00", fields.signingKeyId]
    );
    await db.execute("UPDATE fireblocks_csr_requests SET expires_at = ? WHERE id = ?", [
      "2020-01-01T01:30:00+01:00",
      unused,
    ]);
    await db.execute("UPDATE fireblocks_csr_requests SET expires_at = ? WHERE id = ?", [
      new Date(Date.now() - 30 * 60_000).toISOString(),
      recent,
    ]);
    await db.execute("UPDATE fireblocks_csr_requests SET expires_at = 'unreadable' WHERE id = ?", [
      unreadable,
    ]);
    expect(await new FireblocksCsrRepository(db).listExpired(1)).toEqual([
      expect.objectContaining({ id: unused }),
    ]);

    await eraseExpiredFireblocksCsrs(testEnv, { deadlineMs: performance.now() + 60_000 });

    expect(safeProxy.destroyed).toEqual([
      `${unusedSecret}/versions/1`,
      `${unusedSecret}/versions/2`,
    ]);
    expect(await csrStatuses([fields.signingKeyId, unused, recent, unreadable])).toEqual({
      [fields.signingKeyId]: "archived",
      [unused]: "archived",
      [recent]: "active",
      [unreadable]: "active",
    });
  });

  it("erases no CSR once its deadline has passed", async () => {
    await getDb(env).execute(
      "UPDATE fireblocks_csr_requests SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      [fields.signingKeyId]
    );
    const listExpired = FireblocksCsrRepository.prototype.listExpired;
    vi.spyOn(FireblocksCsrRepository.prototype, "listExpired").mockImplementation(async function (
      this: FireblocksCsrRepository,
      limit
    ) {
      const rows = await listExpired.call(this, limit);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return rows;
    });

    await eraseExpiredFireblocksCsrs(testEnv, { deadlineMs: performance.now() });

    expect(safeProxy.destroyed).toEqual([]);
    expect(await csrStatuses([fields.signingKeyId])).toEqual({
      [fields.signingKeyId]: "active",
    });
  });

  it("requires an entitled credential administrator and meters CSR generation", async () => {
    // The setup CSR may have landed in a different rate-limit window.
    await clearKVStores(env);
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await newRegistration(PROJECT_ID);
    await newRegistration(PROJECT_ID);
    await newRegistration(PROJECT_ID);
    expect((await request("/fireblocks/csr", {})).status).toBe(429);
    await setOrganizationProviderOverrides(getDb(env), ORGANIZATION_ID, {
      custody: { fireblocks: false },
    });
    expect((await request("/fireblocks/csr")).status).toBe(403);
  });
});

describe("Fireblocks vault discovery and selection", () => {
  it("lists named Solana vaults through Safe Proxy under the CSR's key and the API key, storing nothing and keeping pagination on Fireblocks", async () => {
    const csr = await csrKey(fields.signingKeyId);
    const writes = safeProxy.writes.length;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const sent = new Request(input, init);
      const proxied = required(safeProxyRequest(sent));
      const url = new URL(proxied.path, safeProxyBase("fireblocks", "devnet"));
      expect(proxied).toMatchObject({ provider: "fireblocks", credentialRef: csr.key_version_ref });
      expect(url.pathname).toBe("/v1/vault/accounts_paged");
      expect(url.searchParams.get("assetId")).toBe("SOL_TEST");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(sent.method).toBe("GET");
      expect(sent.headers.get("sdp-fireblocks-api-key")).toBe(fields.apiKey);
      return fromProvider({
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
    expect(
      new URL(
        required(safeProxyRequest(new Request(String(required(fetch.mock.calls[1])[0])))).path,
        safeProxyBase("fireblocks", "devnet")
      ).searchParams.get("after")
    ).toBe("page&2");
    expect(safeProxy.writes).toHaveLength(writes);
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
      (
        await projectRequest(
          "/fireblocks/vaults/discover",
          input,
          `${PROJECT_ID}_production`,
          crypto.randomUUID()
        )
      ).status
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
      fromProvider("upstream secret body", { status: 401 })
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
    expect(completed.status, await completed.clone().text()).toBe(200);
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
      const registration = await newRegistration(PROJECT_ID);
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
          fields: { ...(await newRegistration(PROJECT_ID)), apiKey: "replacement-key" },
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
      const registration = await newRegistration(PROJECT_ID);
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
    const submitted = await projectRequest(
      "/provider-credentials",
      payload,
      PROJECT_ID,
      idempotencyKey
    );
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
      (await projectRequest("/provider-credentials", payload, PROJECT_ID, idempotencyKey)).status
    ).toBe(201);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(
      (
        await projectRequest(
          "/provider-credentials",
          selectedPayload(["0"]),
          PROJECT_ID,
          idempotencyKey
        )
      ).status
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

  it("reconnects a vault retained by migration 0264 without reactivating the old wallet", async () => {
    selectedVaultResponses();
    const previous = await connect(PROJECT_ID);
    const db = getDb(env);
    const targets = new CustodyRuntimeTargets(db, testEnv);
    const scope = { organizationId: ORGANIZATION_ID, projectId: PROJECT_ID };
    const previousWallet = required(
      await targets.findOperationalWallet({ ...scope, walletId: "fb_0" })
    );
    const history = await attachedState(previous.connectionId);
    await db.execute(
      "UPDATE custody_connections SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
      [previous.connectionId]
    );
    await db.execute(
      "UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
      [previous.providerCredential.id]
    );

    body.fields.signingKeyId = (await newRegistration(PROJECT_ID)).signingKeyId;
    const next = await connectSelectedVaults();
    expect(await attachedState(previous.connectionId)).toEqual(history);
    const wallets = await targets.listWallets({ ...scope, provider: "fireblocks" });
    expect(wallets).toHaveLength(2);
    const reconnected = required(wallets.find((wallet) => wallet.publicKey === ADDRESS));
    expect(reconnected).toMatchObject({
      custodyConnectionId: next.connectionId,
      walletId: "fb_0",
    });
    expect(
      await targets.findOperationalWalletIdsByAddress({ ...scope, publicKey: ADDRESS })
    ).toEqual([reconnected.id]);
    await targets.admitRuntimeExecution({ ...scope, custodyWalletId: reconnected.id });
    await expect(
      targets.admitRuntimeExecution({ ...scope, custodyWalletId: previousWallet.id })
    ).rejects.toMatchObject({ details: { reason: "runtime_execution_unavailable" } });
  });

  it("rejects the whole selection for a live duplicate and accepts a corrected replacement", async () => {
    selectedVaultResponses();
    await connect(PROJECT_ID);
    body.fields.signingKeyId = (await newRegistration(PROJECT_ID)).signingKeyId;
    const submitted = await request("/provider-credentials", selectedPayload(["7", "0"]));
    expect(submitted.status).toBe(201);
    const { connectionId } = (await submitted.json()).data;
    const path = `/connections/${connectionId}/complete-installation`;
    const completed = await request(path, {});
    expect(completed.status).toBe(409);
    expect(await completed.json()).toMatchObject({
      error: { details: { reason: "provider_account_already_connected" } },
    });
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

    const replay = await request(path, {});
    expect(replay.status).toBe(200);
    expect((await replay.json()).data.completion).toMatchObject({
      status: "failed",
      code: "provider_account_already_connected",
    });

    body.fields.signingKeyId = (await newRegistration(PROJECT_ID)).signingKeyId;
    const replacement = await request(
      `/connections/${connectionId}/provider-credentials`,
      selectedPayload(["7"])
    );
    expect(replacement.status).toBe(201);
    const retried = await request(path, {});
    expect((await retried.json()).data.completion.status).toBe("success");
    expect(await attachedState(connectionId)).toMatchObject([{ wallet_id: "fb_7" }]);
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
    const connection = await connect(PROJECT_ID);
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
    const response = await projectRequest(path, {}, PROJECT_ID, key);
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).data).toMatchObject({
      acknowledged: true,
      proposal: { status: "CANCELLED", canCancel: false },
    });
    expect((await projectRequest(path, {}, PROJECT_ID, key)).status).toBe(200);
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
    expect((await projectRequest(path, {}, PROJECT_ID, key)).status).toBe(403);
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
    const response = await projectRequest(
      `/fireblocks/proposals/signing/${fixture.id}/cancel`,
      {},
      `${PROJECT_ID}_production`,
      crypto.randomUUID()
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
      message:
        "Fireblocks reports a conflicting request. Check the request's status before trying again.",
      details: { provider: "fireblocks", operation: "proposal.read", reason: "other_request" },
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
