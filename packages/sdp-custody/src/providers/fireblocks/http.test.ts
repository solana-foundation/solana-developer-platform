import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { aroundEach, describe, it } from "vitest";
import { inClusterScope } from "#/test/cluster-scope";
import { testRuntime } from "#/test/runtime";
import { FireblocksApiError, fireblocksIdempotencyKey, fireblocksRequest } from "./http";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const params = {
  apiKey: "test-api-user",
  apiSecretPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  method: "POST" as const,
  uri: "/v1/transactions",
  body: { operation: "TRANSFER", assetId: "SOL" },
};

describe("fireblocksIdempotencyKey", () => {
  it.each([
    [
      "hashes a key longer than 40 characters whole to 40",
      "sdp-proposal-6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
      "a10c76b5880dd29931e729afa7d2d271232e2908",
    ],
    [
      "keeps a 40-character key as it is",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
    ],
  ])("%s", async (_case, key, sent) => {
    assert.equal(await fireblocksIdempotencyKey(key), sent);
  });
});

describe("Fireblocks host", () => {
  it.each([
    ["devnet", "https://sandbox-api.fireblocks.io/v1/transactions"],
    ["mainnet-beta", "https://api.fireblocks.io/v1/transactions"],
  ] as const)("sends %s requests to %s", async (cluster, url) => {
    const urls: string[] = [];
    const rt = testRuntime(async (requested) => {
      urls.push(String(requested));
      return Response.json({ id: "transaction" });
    });
    await inClusterScope(cluster, () => fireblocksRequest(rt, params));
    assert.deepEqual(urls, [url]);
  });
});

describe("Fireblocks HTTP contract", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("sends the body with the Fireblocks form of the request's idempotency key", async () => {
    const sent: { key: string | null; body: string }[] = [];
    const rt = testRuntime(async (_url, init) => {
      assert.ok(init);
      sent.push({ key: new Headers(init.headers).get("Idempotency-Key"), body: String(init.body) });
      return Response.json({ id: "transaction" });
    });
    await fireblocksRequest(rt, {
      ...params,
      idempotencyKey: "sdp-proposal-6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
    });
    assert.deepEqual(sent, [
      {
        key: "a10c76b5880dd29931e729afa7d2d271232e2908",
        body: '{"operation":"TRANSFER","assetId":"SOL"}',
      },
    ]);
  });

  it("retains numeric error codes and request IDs without retaining provider message text", async () => {
    await assert.rejects(
      fireblocksRequest(
        testRuntime(async () =>
          Response.json(
            { code: 9003, message: "sensitive provider text" },
            { status: 400, headers: { "x-request-id": "provider-request-123" } }
          )
        ),
        params
      ),
      (error: unknown) => {
        assert.ok(error instanceof FireblocksApiError);
        assert.equal(error.status, 400);
        assert.equal(error.providerCode, 9003);
        assert.equal(error.requestId, "provider-request-123");
        assert.ok(!JSON.stringify(error).includes("sensitive provider text"));
        assert.ok(!error.message.includes("sensitive provider text"));
        return true;
      }
    );
  });

  it("preserves HTTP failure classification when error details are missing or malformed", async () => {
    for (const response of [
      new Response("upstream error", { status: 403 }),
      Response.json({ code: "sensitive provider text" }, { status: 403 }),
    ]) {
      await assert.rejects(
        fireblocksRequest(
          testRuntime(async () => response),
          params
        ),
        (error) => {
          assert.ok(error instanceof FireblocksApiError);
          assert.equal(error.status, 403);
          assert.equal(error.providerCode, undefined);
          return true;
        }
      );
    }
  });
});
