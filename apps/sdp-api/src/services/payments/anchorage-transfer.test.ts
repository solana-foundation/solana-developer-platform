import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { runInClusterScope } from "@sdp/rpc/scope";
import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "@/app";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { credentialDisplayMetadata } from "@/services/custody/byok-credential";
import { reconcilePendingProposals } from "@/services/jobs/reconcile-pending-proposals";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing test value");
  return value;
}

const ORG = "org_anchorage",
  USER = "usr_anchorage",
  PROJECT = "prj_anchorage";
const SOURCE = TEST_SOLANA_ADDRESSES.wallet1,
  DESTINATION = TEST_SOLANA_ADDRESSES.wallet2;
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const SEED = "01".repeat(32);
const SIG =
  "4hXTCkRzt9WyecNzV1XPgCDfGAZzQKNxLXgynz5QDuWJ5NFkqjAvuA3P73N5MtZ7e8KQLD6tPBm53RsNkUqJZiy";
const publicKey = createPublicKey(
  createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(SEED, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  })
);
const testEnv: Env = {
  ...env,
  SDP_RELEASE_CHANNEL: "beta",
  SDP_DEPLOYMENT_MODE: "self_hosted",
  CREDENTIAL_SECRET_STORE_BACKEND: "encrypted_db",
  CUSTODY_ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
};
const paymentApp = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
let token: string, walletId: string, connectionId: string, credentialId: string;
let status: string,
  postCount: number,
  cancelCount: number,
  lostResponse: boolean,
  hideMarker: boolean;
let createBody: Record<string, unknown>;
let settlementPatch: Record<string, unknown>;
let rejectedCreate: number | null;
let expectedApiKey: string, walletAddress: string;
const registration = {
  provider: "anchorage",
  walletLabel: "Treasury",
  fields: {
    credentialLabel: "Anchorage Treasury",
    scope: "project",
    apiKey: "anchorage-test-access",
    signingKeyHex: SEED,
    walletId: "wallet-1",
  },
};
function request(path: string, body?: unknown, key = crypto.randomUUID(), project = PROJECT) {
  return paymentApp.request(
    `/internal/dashboard/custody${path}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": project,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    testEnv
  );
}
async function send(key = crypto.randomUUID(), patch: Record<string, unknown> = {}) {
  return paymentApp.request(
    "/v1/payments/transfers/execute",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": PROJECT,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        sourceCustodyWalletId: walletId,
        destination: DESTINATION,
        token: "SOL",
        amount: "0.01",
        anchorage: { purpose: "REBALANCE" },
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
    { headers: { Authorization: `Bearer ${token}`, "X-Project-ID": PROJECT } },
    testEnv
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()).data.transfer;
}
async function connect() {
  const submitted = await request("/provider-credentials", registration);
  expect(submitted.status, await submitted.clone().text()).toBe(201);
  const { data } = await submitted.json();
  connectionId = data.connectionId;
  credentialId = data.providerCredential.id;
  const completed = await request(`/connections/${connectionId}/complete-installation`, {});
  expect(completed.status, await completed.clone().text()).toBe(200);
  expect((await completed.json()).data.completion.status).toBe("success");
  const wallet = await getDb(env).queryOne<{ id: string }>(
    "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
    [connectionId]
  );
  if (!wallet) throw new Error("Anchorage wallet was not imported");
  walletId = wallet.id;
}
function transaction() {
  return {
    id: "withdrawal-1",
    walletId: "wallet-1",
    assetType: createBody.assetType ?? "SOL",
    transactionType: "WITHDRAW",
    description: hideMarker ? "Unavailable marker" : createBody.description,
    status,
    amount: {
      quantity: `-${String(createBody.amount ?? "0.01")}`,
      assetType: createBody.assetType ?? "SOL",
    },
    destinationAddresses: [DESTINATION],
    ...(status === "SUCCESS"
      ? { blockchainTxId: SIG, fee: { quantity: "-0.000005", assetType: "SOL" } }
      : {}),
    ...settlementPatch,
  };
}
beforeEach(async () => {
  expectedApiKey = registration.fields.apiKey;
  walletAddress = SOURCE;
  testEnv.SDP_RELEASE_CHANNEL = "beta";
  status = "NEEDS_APPROVAL";
  postCount = 0;
  cancelCount = 0;
  lostResponse = false;
  hideMarker = false;
  settlementPatch = {};
  rejectedCreate = null;
  createBody = {};
  await seedTestDatabase(env);
  await clearKVStores(env);
  token = await seedCustodyAdmin(testEnv, {
    organizationId: ORG,
    userId: USER,
    projectId: PROJECT,
    tier: "enterprise",
  });
  await getDb(env).execute(
    "UPDATE organizations SET settings = (settings::jsonb || ?::jsonb)::text WHERE id = ?",
    [JSON.stringify({ providerOverrides: { custody: { anchorage: true } } }), ORG]
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.anchorage-staging.com");
    const headers = new Headers(init?.headers);
    expect(headers.get("Api-Access-Key")).toBe(expectedApiKey);
    expect(
      verify(
        null,
        Buffer.from(
          `${headers.get("Api-Timestamp")}${required(init).method}${url.pathname}${url.search}${init?.body ?? ""}`
        ),
        publicKey,
        Buffer.from(required(headers.get("Api-Signature")), "hex")
      )
    ).toBe(true);
    if (url.pathname === "/v2/apikey")
      return Response.json({ data: { id: "key-1", permissions: [] } });
    if (url.pathname === "/v2/wallets/wallet-1")
      return Response.json({
        data: {
          walletId: "wallet-1",
          vaultId: "vault-1",
          networkId: "SOL",
          type: "WALLET",
          isArchived: false,
          depositAddress: { address: walletAddress },
        },
      });
    if (url.pathname === "/v2/asset-types")
      return Response.json({
        data: [
          { assetType: "SOL", networkId: "SOL", decimals: 9 },
          { assetType: "USDC_SOL", networkId: "SOL", decimals: 6, onchainIdentifier: USDC },
        ],
      });
    const destination = {
      id: "td-1",
      type: "crypto",
      crypto: { address: DESTINATION, networkId: "SOL", assetType: "SOL", isNetworkLevel: true },
    };
    if (url.pathname === "/v2/trusted_destinations")
      return Response.json({ data: [destination], page: { next: null } });
    if (url.pathname === "/v2/trusted_destinations/td-1")
      return Response.json({ data: destination });
    if (url.pathname === "/v2/transactions/withdrawal") {
      postCount += 1;
      createBody = JSON.parse(String(init?.body));
      const claimed = await getDb(env).queryOne<{ provider_phase: string }>(
        "SELECT provider_phase FROM custody_proposals WHERE payment_transfer_id = ?",
        [createBody.idempotentId]
      );
      expect(claimed?.provider_phase).toBe("submitting");
      if (lostResponse) throw new Error("Connection lost after Anchorage accepted");
      if (rejectedCreate)
        return Response.json({ message: "secret-provider-text" }, { status: rejectedCreate });
      return Response.json({ data: { withdrawalId: "withdrawal-1" } }, { status: 201 });
    }
    if (url.pathname === "/v2/transactions/withdrawal-1/reject") {
      cancelCount += 1;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/v2/transactions/withdrawal-1")
      return Response.json({ data: transaction() });
    if (url.pathname === "/v2/transactions")
      return Response.json({ data: [transaction()], page: { next: null } });
    throw new Error(`Unexpected Anchorage call ${init?.method} ${url.pathname}`);
  });
});
afterEach(() => vi.restoreAllMocks());
describe("Anchorage BYOK through HTTP, PostgreSQL, Redis, and signed provider transport", () => {
  it("never exposes a complete short API access key as display metadata", () => {
    expect(credentialDisplayMetadata({ ...registration.fields, apiKey: "tiny" })).toEqual({
      apiKeySuffix: undefined,
    });
    expect(credentialDisplayMetadata(registration.fields)).toEqual({ apiKeySuffix: "cess" });
  });
  it("imports, encrypts credentials, claims before POST, and settles with provider evidence", async () => {
    await connect();
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(200);
    const transfer = (await response.json()).data.transfer;
    expect(transfer.status).toBe("processing");
    expect(transfer.anchorage).toMatchObject({
      transactionId: "withdrawal-1",
      status: "INITIATING",
    });
    expect(createBody.withdrawalAmlQuestionnaire).toEqual({
      purpose: "REBALANCE",
      originatorType: "MY_ORGANIZATION",
      useTrustedDestinationAml: true,
    });
    const credential = await getDb(env).queryOne<{ encrypted_secret_payload: string }>(
      "SELECT encrypted_secret_payload FROM provider_credentials WHERE id = ?",
      [credentialId]
    );
    expect(required(credential).encrypted_secret_payload).not.toContain(SEED);
    expect(required(credential).encrypted_secret_payload).not.toContain(registration.fields.apiKey);
    status = "SUCCESS";
    const settled = await refresh(transfer.id);
    expect(settled.status).toBe("confirmed");
    expect(settled.signature).toBe(SIG);
    expect(settled.fee).toBe(5000);
    expect(postCount).toBe(1);
  });
  it("settles canonical USDC and accounts for a SOL network fee", async () => {
    await connect();
    const response = await send(crypto.randomUUID(), { token: USDC, amount: "1.234567" });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(createBody.assetType).toBe("USDC_SOL");
    expect(createBody.amount).toBe("1.234567");
    const transfer = (await response.json()).data.transfer;
    status = "SUCCESS";
    const settled = await refresh(transfer.id);
    expect(settled.status).toBe("confirmed");
    expect(settled.fee).toBe(5000);
    expect(postCount).toBe(1);
  });
  it("folds concurrent identical keys and rejects a changed payload without another POST", async () => {
    await connect();
    const key = crypto.randomUUID();
    const responses = await Promise.all([send(key), send(key)]);
    expect(responses.some((response) => response.status === 200)).toBe(true);
    expect(postCount).toBe(1);
    const replay = await send(key);
    expect(replay.status).toBe(200);
    const changed = await send(key, { amount: "0.02" });
    expect(changed.status).toBe(422);
    expect(postCount).toBe(1);
  });
  it("recovers an accepted withdrawal after a lost response without resubmission", async () => {
    await connect();
    lostResponse = true;
    const response = await send();
    expect(response.status).toBe(200);
    const transfer = (await response.json()).data.transfer;
    status = "SUCCESS";
    expect((await refresh(transfer.id)).status).toBe("confirmed");
    expect(postCount).toBe(1);
  });
  it("retains uncertainty when the lost-response correlation cannot be found", async () => {
    await connect();
    lostResponse = true;
    hideMarker = true;
    const transfer = (await (await send()).json()).data.transfer;
    await getDb(env).execute(
      "UPDATE custody_proposals SET created_at = '2020-01-01T00:00:00.000Z' WHERE payment_transfer_id = ?",
      [transfer.id]
    );
    expect((await refresh(transfer.id)).status).toBe("processing");
    expect(postCount).toBe(1);
    const row = await getDb(env).queryOne<{ provider_phase: string }>(
      "SELECT provider_phase FROM custody_proposals WHERE payment_transfer_id = ?",
      [transfer.id]
    );
    expect(required(row).provider_phase).toBe("submitting");
  });
  it.each([401, 403, 400, 429])(
    "records a definitive provider refusal %s without leaking its body",
    async (httpStatus) => {
      await connect();
      rejectedCreate = httpStatus;
      const response = await send();
      expect(response.status).toBe(400);
      const payload = await response.json();
      const failed = await getDb(env).queryOne<{ status: string }>(
        "SELECT status FROM payment_transfers WHERE id = ?",
        [createBody.idempotentId]
      );
      expect(failed?.status).toBe("failed");
      expect(JSON.stringify(payload)).not.toContain("secret-provider-text");
      expect(postCount).toBe(1);
    }
  );
  it("never settles a different destination or amount", async () => {
    await connect();
    const transfer = (await (await send()).json()).data.transfer;
    status = "SUCCESS";
    settlementPatch = { amount: { quantity: "-1", assetType: "SOL" } };
    expect((await refresh(transfer.id)).status).toBe("processing");
    settlementPatch = { destinationAddresses: [SOURCE] };
    expect((await refresh(transfer.id)).status).toBe("processing");
  });
  it("gates setup and execution off stable before any withdrawal", async () => {
    testEnv.SDP_RELEASE_CHANNEL = "stable";
    expect((await request("/provider-credentials", registration)).status).toBe(403);
    testEnv.SDP_RELEASE_CHANNEL = "beta";
    await connect();
    testEnv.SDP_RELEASE_CHANNEL = "stable";
    expect((await send()).status).toBe(403);
    expect(postCount).toBe(0);
  });
  it("requires a purpose and rejects custom tokens before the provider POST", async () => {
    await connect();
    expect((await send(crypto.randomUUID(), { anchorage: undefined })).status).toBe(400);
    expect((await send(crypto.randomUUID(), { token: SOURCE })).status).toBe(400);
    expect(postCount).toBe(0);
  });
  it("lists and cancels only this project's Anchorage proposals, and replays cancellation", async () => {
    await connect();
    const transfer = (await (await send()).json()).data.transfer;
    const list = await request(`/anchorage/proposals?walletId=${walletId}&kind=transfer`);
    expect(list.status).toBe(200);
    expect((await list.json()).data.proposals).toMatchObject([
      { id: transfer.id, canCancel: true },
    ]);
    expect(
      (await request(`/anchorage/proposals?walletId=someone-elses-wallet&kind=transfer`)).status
    ).toBe(404);
    const key = crypto.randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      const cancel = await request(`/anchorage/proposals/transfer/${transfer.id}/cancel`, {}, key);
      expect(cancel.status, await cancel.clone().text()).toBe(200);
      expect((await cancel.json()).data).toMatchObject({ acknowledged: true });
    }
    expect(cancelCount).toBe(1);
    expect((await refresh(transfer.id)).status).toBe("processing");
    status = "REJECTED";
    expect((await refresh(transfer.id)).status).toBe("failed");
  });
  it("binds rotation to the wallet and address and can roll back a successful rotation", async () => {
    await connect();
    const original = credentialId;
    walletAddress = DESTINATION;
    expectedApiKey = "replacement-key";
    const fields = { apiKey: expectedApiKey, signingKeyHex: SEED, walletId: "wallet-1" };
    const refused = await request(`/provider-credentials/${original}/rotate`, {
      provider: "anchorage",
      fields,
    });
    expect(refused.status, await refused.clone().text()).toBe(200);
    expect((await refused.json()).data.rotation).toMatchObject({
      status: "failed",
      code: "provider_account_mismatch",
    });
    walletAddress = SOURCE;
    const rotated = await request(`/provider-credentials/${original}/rotate`, {
      provider: "anchorage",
      fields,
    });
    expect(rotated.status, await rotated.clone().text()).toBe(200);
    const rotation = (await rotated.json()).data;
    expect(rotation.rotation.status).toBe("success");
    const transfer = await send();
    expect(transfer.status, await transfer.clone().text()).toBe(200);
    expectedApiKey = registration.fields.apiKey;
    const rolledBack = await request(
      `/provider-credentials/${rotation.providerCredential.id}/rollback-rotation`,
      {}
    );
    expect(rolledBack.status, await rolledBack.clone().text()).toBe(200);
    expect(
      await getDb(env).queryOne(
        "SELECT provider_credential_id FROM custody_connections WHERE id = ?",
        [connectionId]
      )
    ).toEqual({ provider_credential_id: original });
  });
  it("requests cancellation after wallet revocation, and only a terminal read settles it", async () => {
    await connect();
    const transfer = (await (await send()).json()).data.transfer;
    await getDb(env).execute("UPDATE custody_wallets SET status = 'archived' WHERE id = ?", [
      walletId,
    ]);
    await getDb(env).execute(
      "UPDATE custody_proposals SET next_check_at = '2020-01-01T00:00:00.000Z' WHERE payment_transfer_id = ?",
      [transfer.id]
    );
    await runInClusterScope({ environment: "sandbox", projectId: null }, () =>
      runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
        reconcilePendingProposals(testEnv)
      )
    );
    expect(cancelCount).toBe(1);
    expect((await refresh(transfer.id)).status).toBe("processing");
    status = "REJECTED";
    expect((await refresh(transfer.id)).status).toBe("failed");
    expect(postCount).toBe(1);
  });
});
