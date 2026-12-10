import { generateKeyPairSigner } from "@solana/kit";
import { aroundEach, describe, expect, it, vi } from "vitest";
import { custodyClusterConfig } from "#/cluster-config";
import { type ProviderCallFailure, UnattributedCallError } from "#/outcome";
import type { CreateWalletRequest } from "#/provider";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";
import { wireSender } from "#/test/wire-sender";
import { FireblocksApiError } from "./http";
import { isFireblocksNativeAsset } from "./native-asset";
import { createFireblocksVaultWallet } from "./provisioning";
import { listFireblocksVaults } from "./vaults";

const { address: VAULT_ADDRESS } = await generateKeyPairSigner();
const noSleep: CustodyProvisioningRuntime["sleep"] = async () => {};
const CREATE_REQUEST: CreateWalletRequest = {
  organizationId: "org",
  projectId: "project",
  idempotencyKey: "create-wallet",
  externalId: null,
  displayName: "sdp-project",
  label: null,
};
async function provision(sleep: CustodyProvisioningRuntime["sleep"]) {
  const sender = wireSender("fireblocks");
  return createFireblocksVaultWallet(
    (request) => sender(request, new AbortController().signal),
    CREATE_REQUEST,
    sleep
  );
}
function requestsSent(fetch: ReturnType<typeof stubProviderFetch>) {
  return fetch.mock.calls.map((call) => {
    const request = new Request(...call);
    const url = new URL(request.url);
    return {
      method: request.method,
      path: url.pathname + url.search,
      key: request.headers.get("Idempotency-Key"),
    };
  });
}
describe("Fireblocks cluster boundaries", () => {
  it.each([
    ["devnet", "SOL_TEST", true],
    ["devnet", "SOL", false],
    ["mainnet-beta", "SOL", true],
    ["mainnet-beta", "SOL_TEST", false],
  ] as const)("on %s, reads a recorded %s asset as native: %s", (cluster, asset, native) => {
    expect(inClusterScope(cluster, () => isFireblocksNativeAsset(asset))).toBe(native);
  });
  it.each([
    ["devnet", "SOL_TEST"],
    ["mainnet-beta", "SOL"],
  ] as const)(
    "creates the %s vault and %s asset wallet, then reads its address, under stable idempotency keys",
    async (cluster, asset) => {
      const fetch = stubProviderFetch();
      for (let attempt = 0; attempt < 2; attempt++)
        fetch
          .mockResolvedValueOnce(Response.json({ id: "0" }))
          .mockResolvedValueOnce(Response.json({}))
          .mockResolvedValueOnce(Response.json({ addresses: [{ address: VAULT_ADDRESS }] }));
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(inClusterScope(cluster, () => provision(noSleep))).resolves.toEqual({
          walletId: "0",
          address: VAULT_ADDRESS,
        });
      const attempt = [
        { method: "POST", path: "/v1/vault/accounts", key: "create-wallet:vault" },
        { method: "POST", path: `/v1/vault/accounts/0/${asset}`, key: "create-wallet:asset" },
        {
          method: "GET",
          path: `/v1/vault/accounts/0/${asset}/addresses_paginated?limit=1`,
          key: null,
        },
      ];
      expect(requestsSent(fetch)).toEqual([...attempt, ...attempt]);
    }
  );
});

describe("Fireblocks vault provisioning", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("provisions a vault that already holds its Solana wallet", async () => {
    stubProviderFetch()
      .mockResolvedValueOnce(Response.json({ id: "0" }))
      .mockResolvedValueOnce(Response.json({ code: 1027 }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ addresses: [{ address: VAULT_ADDRESS }] }));

    await expect(provision(noSleep)).resolves.toEqual({ walletId: "0", address: VAULT_ADDRESS });
  });

  it("reads the new wallet's address five times, a second apart, before giving up", async () => {
    const sleep = vi.fn<CustodyProvisioningRuntime["sleep"]>(async () => {});
    const fetch = stubProviderFetch()
      .mockResolvedValueOnce(Response.json({ id: "0" }))
      .mockResolvedValueOnce(Response.json({}));
    for (let read = 0; read < 5; read++)
      fetch.mockResolvedValueOnce(Response.json({ addresses: [] }));

    await expect(provision(sleep)).rejects.toMatchObject({
      code: "PROVIDER_NOT_CONFIGURED",
      message: "Fireblocks vault wallet created, but no addresses are available",
    });
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(sleep.mock.calls).toEqual([[1000], [1000], [1000], [1000]]);
  });

  it.each([
    [401, "PROVIDER_CREDENTIAL_INVALID"],
    [409, "PROVIDER_NOT_CONFIGURED"],
  ] as const)("answers a vault create refused with HTTP %i as %s", async (status, code) => {
    stubProviderFetch().mockResolvedValueOnce(Response.json({ code: 1234 }, { status }));

    const provisioning = provision(noSleep);

    await expect(provisioning).rejects.toBeInstanceOf(FireblocksApiError);
    await expect(provisioning).rejects.toMatchObject({ status, code, providerCode: 1234 });
  });

  it.each<[string, Response[], Response, ProviderCallFailure]>([
    [
      "a vault create answered HTTP 503",
      [],
      Response.json({ code: 1234 }, { status: 503 }),
      "provider_fault",
    ],
    ["a vault create answered a success with no body", [], new Response(null), "unreadable_answer"],
    [
      "a vault create answered a success with no vault id",
      [],
      Response.json({}),
      "unreadable_answer",
    ],
    [
      "an asset add answered HTTP 503",
      [Response.json({ id: "0" })],
      Response.json({ code: 1234 }, { status: 503 }),
      "provider_fault",
    ],
    [
      "an address read answered HTTP 503",
      [Response.json({ id: "0" }), Response.json({})],
      Response.json({ code: 1234 }, { status: 503 }),
      "provider_fault",
    ],
  ])("leaves the create's outcome unknown on %s", async (_case, before, answer, kind) => {
    const fetch = stubProviderFetch();
    for (const earlier of before) fetch.mockResolvedValueOnce(earlier);
    fetch.mockResolvedValueOnce(answer);

    const provisioning = provision(noSleep);

    await expect(provisioning).rejects.toBeInstanceOf(UnattributedCallError);
    await expect(provisioning).rejects.toMatchObject({
      fault: { kind },
      httpStatus: answer.status,
    });
  });
});

describe("Fireblocks provider boundaries", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("rejects malformed vault IDs and pagination without following provider URLs", async () => {
    for (const page of [
      { accounts: [{ id: "../other", name: "Vault", assets: [] }] },
      { accounts: [], paging: { after: 7 } },
    ]) {
      await expect(listFireblocksVaults(async () => ({ status: 200, body: page }))).rejects.toThrow(
        "Invalid Fireblocks vault page"
      );
    }
  });

  it("reads a full vault page whose answer is past the 256 KiB default cap", async () => {
    const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;
    const otherAssets = Array.from({ length: 120 }, (_, n) => ({
      id: `TOKEN_${n}`.padEnd(48, "_"),
    }));
    const accounts = Array.from({ length: 50 }, (_, n) => ({
      id: String(n + 1),
      name: `Vault ${n + 1}`,
      assets: [{ id: nativeAsset }, ...otherAssets],
    }));
    const page = JSON.stringify({ accounts, paging: {} });
    expect(page.length).toBeGreaterThan(262_144);
    stubProviderFetch().mockResolvedValueOnce(new Response(page));
    const sender = wireSender("fireblocks");

    await expect(listFireblocksVaults(sender)).resolves.toEqual({
      vaults: accounts.map(({ id, name }) => ({ id, name, hasSolanaWallet: true })),
      nextCursor: null,
    });
  });
});
