import { apiTestSupport } from "@sdp/api/test-support";
import { API_KEY_GRANTABLE_ACTIONS } from "@sdp/types/actions";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  cleanupIntegrationSuite,
  createFundedIntegrationWallet,
  initIntegrationSuite,
  RUN_INTEGRATION_TESTS,
  requestAsOrganizationAdmin,
  requestWithApiKey,
  resetIntegrationState,
  SOLANA_CONFIGURED,
} from "#/helpers/integration";

const { TEST_PROJECT } = apiTestSupport;

const walletIdsResponse = z.object({
  data: z.object({ wallets: z.array(z.object({ walletId: z.string() })) }),
});
const issuedKeyResponse = z.object({
  data: z.object({ apiKey: z.object({ id: z.string(), key: z.string() }) }),
});
const rotateResponse = z.object({
  data: z.object({
    apiKey: z.object({ key: z.string() }),
    previousKey: z.object({ id: z.string() }),
  }),
});
const errorResponse = z.object({ error: z.object({ code: z.string() }) });

describe.skipIf(!SOLANA_CONFIGURED || !RUN_INTEGRATION_TESTS)("API Key Rotation Lifecycle", () => {
  let apiKeyHash: string;
  // Keys are managed by a signed-in organization admin, never a key (HOO-2099).
  let adminRequest: Awaited<ReturnType<typeof requestAsOrganizationAdmin>>;

  beforeAll(async () => {
    const init = await initIntegrationSuite();
    apiKeyHash = init.apiKeyHash;
  });

  afterAll(async () => {
    await cleanupIntegrationSuite();
  });

  beforeEach(async () => {
    await resetIntegrationState(apiKeyHash);
    adminRequest = await requestAsOrganizationAdmin();
  });

  it("rotates a selected-wallet key: the old key stops at once and the new one sees the wallet", {
    timeout: 240000,
  }, async () => {
    const wallet = await createFundedIntegrationWallet({
      label: "Rotation Wallet",
      fundLamports: 5_000_000,
    });
    const listedWalletIds = async (response: Response) => {
      expect(response.status).toBe(200);
      return walletIdsResponse.parse(await response.json()).data.wallets.map((w) => w.walletId);
    };

    const createKeyRes = await adminRequest(`/v1/projects/${TEST_PROJECT.id}/api-keys`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: `Rotation key ${Date.now()}`,
        grants: [...API_KEY_GRANTABLE_ACTIONS],
        walletScope: "selected",
        walletIds: [wallet.id],
      }),
    });

    expect(createKeyRes.status).toBe(201);
    const originalKey = issuedKeyResponse.parse(await createKeyRes.json()).data.apiKey;
    const originalKeyRequest = requestWithApiKey(originalKey.key);
    expect(await listedWalletIds(await originalKeyRequest("/v1/wallets"))).toContain(
      wallet.walletId
    );

    const rotateRes = await adminRequest(`/v1/api-keys/${originalKey.id}/rotate`, {
      method: "POST",
    });

    expect(rotateRes.status).toBe(201);
    const rotation = rotateResponse.parse(await rotateRes.json()).data;
    expect(rotation.previousKey.id).toBe(originalKey.id);

    const oldKeyRes = await originalKeyRequest("/v1/wallets");
    expect(oldKeyRes.status).toBe(401);
    expect(errorResponse.parse(await oldKeyRes.json()).error.code).toBe("REVOKED_API_KEY");
    expect(
      await listedWalletIds(await requestWithApiKey(rotation.apiKey.key)("/v1/wallets"))
    ).toContain(wallet.walletId);
  });
});
