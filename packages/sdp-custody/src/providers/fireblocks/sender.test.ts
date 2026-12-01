import { generateKeyPairSync } from "node:crypto";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { jwtVerify } from "jose";
import { aroundEach, assert, describe, expect, it } from "vitest";
import type { ProviderRequest } from "#/provider";
import { createFireblocksSender } from "#/providers/fireblocks/sender";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const CREDENTIAL = {
  apiKey: "api-user-1",
  apiSecretPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

/** The request fetch received after `request` was sent through a Fireblocks sender. */
async function fetchedRequest(request: ProviderRequest): Promise<Request> {
  const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({}));
  const send = await createFireblocksSender(CREDENTIAL);
  await send(request, new AbortController().signal);
  const call = fetch.mock.lastCall;
  assert.isDefined(call);
  return new Request(...call);
}

describe("createFireblocksSender on each cluster", () => {
  it.each<[SolanaCluster, string]>([
    ["devnet", "https://sandbox-api.fireblocks.io/v1/transactions/tx-1"],
    ["mainnet-beta", "https://api.fireblocks.io/v1/transactions/tx-1"],
  ])("sends %s requests to %s", async (cluster, url) => {
    const fetched = await inClusterScope(cluster, () =>
      fetchedRequest({ method: "GET", path: "/v1/transactions/tx-1" })
    );

    expect(fetched.url).toBe(url);
  });
});

describe("createFireblocksSender", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it.each<[string, ProviderRequest, string, string]>([
    [
      "a request with a body",
      { method: "POST", path: "/v1/transactions", body: { operation: "PROGRAM_CALL" } },
      '{"operation":"PROGRAM_CALL"}',
      "2882eae20e6b010f85f9b4912eff746fa101e551c400d0c7ff6d478b6615f1a2",
    ],
    [
      "a request without one",
      { method: "GET", path: "/v1/transactions/tx-1" },
      "",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ],
  ])(
    "signs %s with a token naming its path and the hash of the body sent",
    async (_case, request, sentBody, bodyHash) => {
      const fetched = await fetchedRequest(request);

      expect(await fetched.text()).toBe(sentBody);
      expect(fetched.headers.get("X-API-Key")).toBe("api-user-1");
      const authorization = fetched.headers.get("Authorization");
      assert.isNotNull(authorization);
      const [scheme, token] = authorization.split(" ");
      expect(scheme).toBe("Bearer");
      assert.isDefined(token);
      const { payload } = await jwtVerify(token, publicKey);
      expect(payload).toMatchObject({ uri: request.path, bodyHash, sub: "api-user-1" });
    }
  );

  it.each([
    [
      "hashes a key longer than 40 characters to 40",
      "sdp-proposal-6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
      "a10c76b5880dd29931e729afa7d2d271232e2908",
    ],
    [
      "sends a 40-character key as it is",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
    ],
  ])("%s", async (_case, idempotencyKey, sent) => {
    const fetched = await fetchedRequest({
      method: "POST",
      path: "/v1/transactions",
      body: { operation: "PROGRAM_CALL" },
      idempotencyKey,
    });

    expect(fetched.headers.get("Idempotency-Key")).toBe(sent);
  });

  it("rejects a credential whose secret is not a usable private key", async () => {
    await expect(
      createFireblocksSender({ apiKey: "api-user-1", apiSecretPem: "not a private key" })
    ).rejects.toThrow();
  });
});
