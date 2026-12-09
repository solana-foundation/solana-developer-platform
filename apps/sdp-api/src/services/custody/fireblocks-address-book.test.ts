import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { SAFE_PROXY_CREDENTIAL_REF_HEADER } from "@sdp/types/safe-proxy";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "@/app";
import { getDb } from "@/db/client";
import type { JsonValue } from "@/lib/idempotency";
import { seedProjectApiKey, testApiKey } from "@/test/helpers/api-keys";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import {
  credentialRef,
  FIREBLOCKS_BYOK_ADMIN,
  fireblocksByokDashboard,
  fireblocksByokEnv,
  fireblocksPath,
} from "@/test/helpers/fireblocks-byok";
import { reuseOneFireblocksCsrKey } from "@/test/helpers/fireblocks-csr";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import { fromProvider } from "@/test/helpers/safe-proxy";

const {
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  userId: USER_ID,
} = FIREBLOCKS_BYOK_ADMIN;
const ADDRESS = syntheticAddress(1);
const OTHER_ADDRESS = syntheticAddress(2);
const testEnv = fireblocksByokEnv();
const dashboard = fireblocksByokDashboard(testEnv);
const { session } = dashboard;

beforeEach(async () => {
  reuseOneFireblocksCsrKey();
  await dashboard.start();
});
afterEach(() => vi.restoreAllMocks());

const api = createApp({
  rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
});
const contactId = "cpty_book";
const accountId = "counterparty_account_book";
let walletId: string;
let connectionId: string;
let external: JsonValue[];
let internal: JsonValue[];
let calls: { path: string; method: string; body: unknown; key: string | null }[];
let failRead = false;
function entry(status = "APPROVED", assetId = "SOL_TEST", address = OTHER_ADDRESS) {
  return {
    id: "wallet",
    name: "Fireblocks contact",
    assets: [{ id: assetId, address, status }],
  };
}
async function ready() {
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => fromProvider({ addresses: [{ address: ADDRESS }] }));
  const connected = await dashboard.connect(PROJECT_ID);
  connectionId = connected.connectionId;
  const ref = await credentialRef(connected.providerCredential.id);
  const db = getDb(env);
  walletId = required(
    await db.queryOne<{ id: string }>(
      "SELECT id FROM custody_wallets WHERE custody_connection_id = ?",
      [connectionId]
    )
  ).id;
  await db.execute(
    "INSERT INTO counterparties (id, organization_id, project_id, entity_type, display_name, provider_data) VALUES (?, ?, ?, 'business', 'My SDP name', '{}'::jsonb)",
    [contactId, ORGANIZATION_ID, PROJECT_ID]
  );
  await db.execute(
    "INSERT INTO counterparty_accounts (id, organization_id, project_id, counterparty_id, account_kind, label, details, network, address) VALUES (?, ?, ?, ?, 'crypto_wallet', 'Saved address', ?::jsonb, 'solana', ?)",
    [
      accountId,
      ORGANIZATION_ID,
      PROJECT_ID,
      contactId,
      JSON.stringify({ network: "solana", address: OTHER_ADDRESS }),
      OTHER_ADDRESS,
    ]
  );
  external = [];
  internal = [];
  calls = [];
  failRead = false;
  mock.mockImplementation(async (url, init) => {
    const path = fireblocksPath(url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    expect(headers.get(SAFE_PROXY_CREDENTIAL_REF_HEADER)).toBe(ref);
    calls.push({
      path,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      key: headers.get("Idempotency-Key"),
    });
    if (method === "GET") {
      if (failRead) return fromProvider({ message: "sensitive provider detail" }, { status: 503 });
      if (path === "/v1/external_wallets") return fromProvider(external);
      if (path === "/v1/internal_wallets") return fromProvider(internal);
      if (path === "/v1/supported_assets")
        return fromProvider([
          {
            id: "USDC_SOL",
            nativeAsset: "SOL_TEST",
            issuerAddress: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
            type: "SOL_ASSET",
            decimals: 6,
          },
        ]);
    }
    throw new Error(`Unexpected provider call: ${method} ${path}`);
  });
}
function selection() {
  return { walletId, counterpartyId: contactId, accountId, token: "SOL", address: OTHER_ADDRESS };
}
async function bookRequest(overrides = {}, projectId = PROJECT_ID) {
  const input = { ...selection(), ...overrides };
  return api.request(
    `/internal/dashboard/fireblocks/destination-eligibility?${new URLSearchParams(input)}`,
    { headers: { Authorization: `Bearer ${session.token}`, "X-Project-ID": projectId } },
    testEnv
  );
}
describe("Fireblocks read-only address book", () => {
  it("answers concurrent checks of one destination from one read of both address books", async () => {
    await ready();
    internal = [entry()];
    const replies = await Promise.all([bookRequest(), bookRequest()]);
    for (const reply of replies) expect((await reply.json()).data.state).toBe("approved");
    expect(calls.map((call) => `${call.method} ${call.path}`).sort()).toEqual([
      "GET /v1/external_wallets",
      "GET /v1/internal_wallets",
    ]);
  });
  it("does not turn provider failures or malformed books into an absent address or cache failures", async () => {
    await ready();
    failRead = true;
    const failed = await bookRequest();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("sensitive provider detail");
    failRead = false;
    external = [{ id: "bad-wallet", assets: [] }];
    expect((await bookRequest()).status).toBe(503);
    external = [];
    expect((await (await bookRequest()).json()).data.state).toBe("not_whitelisted");
  });
  it("rejects changed addresses and cross-project access before provider calls", async () => {
    await ready();
    expect((await bookRequest({ address: ADDRESS })).status).toBe(409);
    expect((await bookRequest({}, `${PROJECT_ID}_production`)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
  it("refuses the advisory for a wallet that may not execute, before provider calls", async () => {
    await ready();
    await getDb(env).execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
      walletId,
    ]);
    const response = await bookRequest();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: "CONFLICT",
      message: "Custody Connection is unavailable",
    });
    expect(calls).toEqual([]);
  });
  it("refuses the advisory for a Managed wallet, which signs instead of proposing", async () => {
    await ready();
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      provider: "fireblocks",
      id: "cwlt_book_managed",
      walletId: "fireblocks_wallet_book_managed",
      purpose: "transfer",
    });
    const response = await bookRequest({ walletId: "cwlt_book_managed" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({
      code: "BAD_REQUEST",
      message: "An active Fireblocks BYOK wallet is required",
    });
    expect(calls).toEqual([]);
  });
  it("rejects API keys on the internal dashboard book endpoint", async () => {
    await ready();
    const key = testApiKey("key_book_read");
    await seedProjectApiKey(getDb(env), testEnv, {
      key,
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      createdBy: USER_ID,
      grants: ["wallets.read", "counterparties.read"],
    });
    session.token = key.raw;
    expect((await bookRequest()).status).toBe(403);
    expect(calls).toEqual([]);
  });
});
