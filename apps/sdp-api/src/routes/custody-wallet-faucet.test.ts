import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { HUMAN_SESSION_REQUIRED_MESSAGE } from "@/middleware/human-session";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedProjectApiKey } from "@/test/helpers/api-keys";
import { clerkAdminHeaders } from "@/test/helpers/clerk-member";
import {
  installClusterRpcResponder,
  type StubSignatureStatus,
  signatureStatusesReply,
} from "@/test/helpers/cluster-rpc";
import { seedTestCustodyRows } from "@/test/helpers/custody";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { syntheticSignature } from "@/test/helpers/parsed-transactions";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const ORGANIZATION_ID = "org_custody_wallet_faucet";
const USER_ID = "usr_custody_wallet_faucet";
const SANDBOX_PROJECT_ID = "prj_custody_wallet_faucet_sandbox";
const PRODUCTION_PROJECT_ID = `${SANDBOX_PROJECT_ID}_production`;
const CUSTODY_CONFIG_ID = "cust_cfg_custody_wallet_faucet";
const CUSTODY_WALLET_ID = "cwlt_custody_wallet_faucet";
const CONNECTION_WALLET_ID = "cwlt_custody_wallet_faucet_connection";
const OTHER_PROJECT_WALLET_ID = "cwlt_custody_wallet_faucet_other_project";
const AIRDROP_SIGNATURE = syntheticSignature(1);
const CONFIRMED_STATUS = {
  slot: 101,
  confirmations: 1,
  confirmationStatus: "confirmed",
  err: null,
} as const satisfies StubSignatureStatus;
const API_KEY = {
  id: "key_custody_wallet_faucet",
  raw: "sk_test_custody_wallet_faucet",
  prefix: "sk_test_cwf",
};

const errorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

async function seedSandboxWalletAndApiKey(): Promise<void> {
  const db = getDb(env);
  await db.batch([
    db
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(
        ORGANIZATION_ID,
        "Custody Wallet Faucet Org",
        "custody-wallet-faucet",
        "enterprise",
        "active"
      ),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, ?, ?)")
      .bind(USER_ID, "custody-wallet-faucet@example.com", 1, "active"),
  ]);
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [USER_ID],
    ids: { sandbox: SANDBOX_PROJECT_ID, production: PRODUCTION_PROJECT_ID },
  });
  await seedProjectApiKey(db, env, {
    key: API_KEY,
    organizationId: ORGANIZATION_ID,
    projectId: SANDBOX_PROJECT_ID,
    createdBy: USER_ID,
    grants: ["wallets.execute"],
  });
  await seedTestCustodyRows(env, {
    configs: [
      {
        id: CUSTODY_CONFIG_ID,
        organizationId: ORGANIZATION_ID,
        projectId: SANDBOX_PROJECT_ID,
        provider: "privy",
        configEncrypted: "test-config",
        status: "active",
      },
    ],
    wallets: [
      {
        id: CUSTODY_WALLET_ID,
        owner: { kind: "config", custodyConfigId: CUSTODY_CONFIG_ID },
        walletId: "privy_wallet_custody_wallet_faucet",
        publicKey: TEST_SOLANA_ADDRESSES.wallet1,
        label: "Faucet wallet",
        purpose: "root",
        status: "active",
      },
    ],
  });
  // The same Connection wallet type in both projects, so only the project differs.
  await seedUnreadPrivyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: SANDBOX_PROJECT_ID,
    createdBy: USER_ID,
    custodyWalletId: CONNECTION_WALLET_ID,
    walletId: "privy_wallet_custody_wallet_faucet_connection",
    publicKey: TEST_SOLANA_ADDRESSES.wallet3,
  });
  await seedUnreadPrivyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: PRODUCTION_PROJECT_ID,
    createdBy: USER_ID,
    custodyWalletId: OTHER_PROJECT_WALLET_ID,
    walletId: "privy_wallet_custody_wallet_faucet_other_project",
    publicKey: TEST_SOLANA_ADDRESSES.wallet2,
  });
}

describe("POST /internal/dashboard/wallets/:walletId/faucet", () => {
  const rpc = installClusterRpcResponder();

  beforeEach(async () => {
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedSandboxWalletAndApiKey();
  });

  it("refuses an API key holding wallets.execute on its own sandbox wallet, before any RPC call", async () => {
    const response = await app.request(
      `/internal/dashboard/wallets/${CUSTODY_WALLET_ID}/faucet`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_KEY.raw}`,
        },
        body: JSON.stringify({}),
      },
      env
    );

    expect(response.status).toBe(403);
    expect(errorSchema.parse(await response.json()).error).toEqual({
      code: "FORBIDDEN",
      message: HUMAN_SESSION_REQUIRED_MESSAGE,
    });
    expect(rpc.calls).toEqual([]);
  });

  async function requestFaucetAsMember(
    walletId: string,
    body: Record<string, unknown> = {}
  ): Promise<Response> {
    const headers = await clerkAdminHeaders(env, getDb(env), {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      projectId: SANDBOX_PROJECT_ID,
    });
    return app.request(
      `/internal/dashboard/wallets/${walletId}/faucet`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      env
    );
  }

  function airdropRequests() {
    return rpc.requests
      .filter((request) => request.method === "requestAirdrop")
      .map((request) => ({ cluster: request.cluster, recipient: request.params[0] }));
  }

  it("answers 404 for another project's wallet without requesting an airdrop", async () => {
    const response = await requestFaucetAsMember(OTHER_PROJECT_WALLET_ID);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Wallet not found" },
      meta: { requestId: expect.any(String) },
    });
    expect(airdropRequests()).toEqual([]);
  });

  it.each([
    ["Managed", CUSTODY_WALLET_ID, TEST_SOLANA_ADDRESSES.wallet1],
    ["Connection", CONNECTION_WALLET_ID, TEST_SOLANA_ADDRESSES.wallet3],
  ])(
    "airdrops devnet SOL to the project's %s wallet's own address",
    async (_type, walletId, recipient) => {
      rpc.answer("requestAirdrop", AIRDROP_SIGNATURE);
      rpc.respond("getSignatureStatuses", () => signatureStatusesReply([CONFIRMED_STATUS]));

      const response = await requestFaucetAsMember(walletId);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: {
          asset: "sol",
          signature: AIRDROP_SIGNATURE,
          status: "confirmed",
          lamports: "1000000000",
        },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      expect(airdropRequests()).toEqual([{ cluster: "devnet", recipient }]);
    }
  );

  describe("stablecoins from their issuers", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it("asks Circle to send devnet USDC to the wallet's own address, with no RPC call", async () => {
      vi.stubEnv("CIRCLE_FAUCET_API_KEY", "circle-faucet-fixture");
      const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      const response = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdc" });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { asset: "usdc", status: "requested" },
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, options] = required(fetchMock.mock.calls[0]);
      const init = required(options);
      expect(String(url)).toBe("https://api.circle.com/v1/faucet/drips");
      expect(JSON.parse(String(init.body))).toEqual({
        address: TEST_SOLANA_ADDRESSES.wallet1,
        blockchain: "SOL-DEVNET",
        usdc: true,
        eurc: false,
      });
      expect(rpc.calls).toEqual([]);
    });

    it("refuses a stablecoin when no Circle faucet key is configured, before calling Circle", async () => {
      vi.stubEnv("CIRCLE_FAUCET_API_KEY", undefined);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const response = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "eurc" });

      expect(errorSchema.parse(await response.json()).error.code).toBe("PROVIDER_NOT_CONFIGURED");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("meters issuer drips per wallet and asset, refusing a second before calling Paxos", async () => {
      const fetchMock = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ id: "transfer" }))
      );
      vi.stubGlobal("fetch", fetchMock);

      expect((await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" })).status).toBe(200);
      const again = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" });
      expect(errorSchema.parse(await again.json()).error.code).toBe("RATE_LIMITED");
      expect((await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "pyusd" })).status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("gives the hour back only when the issuer refused, keeping it when the outcome is unknown", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response("", { status: 400 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: "transfer" })))
        .mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"))
        .mockRejectedValueOnce(new TypeError("fetch failed: connection reset"));
      vi.stubGlobal("fetch", fetchMock);

      const refused = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" });
      expect(errorSchema.parse(await refused.json()).error.code).toBe("SERVICE_UNAVAILABLE");
      expect((await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" })).status).toBe(200);

      const timedOut = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "pyusd" });
      expect(errorSchema.parse(await timedOut.json()).error.code).toBe("SERVICE_UNAVAILABLE");
      const again = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "pyusd" });
      expect(errorSchema.parse(await again.json()).error.code).toBe("RATE_LIMITED");

      vi.stubEnv("CIRCLE_FAUCET_API_KEY", "circle-faucet-fixture");
      const reset = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "eurc" });
      expect(errorSchema.parse(await reset.json()).error.code).toBe("SERVICE_UNAVAILABLE");
      const afterReset = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "eurc" });
      expect(errorSchema.parse(await afterReset.json()).error.code).toBe("RATE_LIMITED");
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("keeps the hour after an issuer 5xx, which may follow a sent drip", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () => new Response("", { status: 502 }));
      vi.stubGlobal("fetch", fetchMock);

      const failed = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" });
      expect(errorSchema.parse(await failed.json()).error.code).toBe("SERVICE_UNAVAILABLE");
      const again = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdg" });
      expect(errorSchema.parse(await again.json()).error.code).toBe("RATE_LIMITED");
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("refuses an asset the faucet does not send", async () => {
      const response = await requestFaucetAsMember(CUSTODY_WALLET_ID, { asset: "usdt" });

      expect(response.status).toBe(400);
      expect(rpc.calls).toEqual([]);
    });
  });
});

describe("GET /internal/dashboard/wallets/faucet", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedSandboxWalletAndApiKey();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function readFaucetAssets(): Promise<unknown> {
    const headers = await clerkAdminHeaders(env, getDb(env), {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      projectId: SANDBOX_PROJECT_ID,
    });
    const response = await app.request("/internal/dashboard/wallets/faucet", { headers }, env);
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: unknown }).data;
  }

  it("lists every asset while Circle's key is configured", async () => {
    vi.stubEnv("CIRCLE_FAUCET_API_KEY", "circle-faucet-fixture");

    await expect(readFaucetAssets()).resolves.toEqual({
      requestable: ["sol", "usdc", "eurc", "pyusd", "usdg"],
    });
  });

  it("leaves Circle's tokens to Circle's site without its key", async () => {
    vi.stubEnv("CIRCLE_FAUCET_API_KEY", "  ");

    await expect(readFaucetAssets()).resolves.toEqual({
      requestable: ["sol", "pyusd", "usdg"],
    });
  });
});
