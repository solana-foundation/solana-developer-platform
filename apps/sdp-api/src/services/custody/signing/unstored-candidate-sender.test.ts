import { generateKeyPairSync } from "node:crypto";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { jwtVerify } from "jose";
import { aroundEach, describe, expect, it } from "vitest";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { required } from "@/test/helpers/required";
import { createUnstoredCandidateSender } from "./unstored-candidate-sender";

aroundEach((runTest) => inSandboxScope(runTest));

describe("a credential read before it is stored", () => {
  it("reaches the cluster's Privy with the app's own credentials", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({ data: [] }));
    const send = await createUnstoredCandidateSender({
      provider: "privy",
      appId: "app-123",
      appSecret: "secret",
    });

    await send({ method: "GET", path: "/wallets" }, new AbortController().signal);

    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(sent.url).toBe("https://api.privy.io/v1/wallets");
    // Base64 of the dummy "app-123:secret"; fetch is stubbed.
    expect(sent.headers.get("Authorization")).toBe("Basic YXBwLTEyMzpzZWNyZXQ=");
    expect(sent.headers.get("privy-app-id")).toBe("app-123");
  });

  it("reaches the cluster's Fireblocks with a token the API user's key signs over the path and body", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({ accounts: [] }));
    const send = await createUnstoredCandidateSender({
      provider: "fireblocks",
      apiKey: "api-user-1",
      apiSecretPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });

    await send(
      { method: "GET", path: "/v1/vault/accounts_paged?limit=50" },
      new AbortController().signal
    );

    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(sent.url).toBe("https://sandbox-api.fireblocks.io/v1/vault/accounts_paged?limit=50");
    expect(sent.headers.get("X-API-Key")).toBe("api-user-1");
    const [scheme, token] = required(sent.headers.get("Authorization")).split(" ");
    expect(scheme).toBe("Bearer");
    const { payload } = await jwtVerify(required(token), publicKey);
    expect(payload).toMatchObject({
      uri: "/v1/vault/accounts_paged?limit=50",
      // SHA-256 of the empty body a read sends.
      bodyHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      sub: "api-user-1",
    });
  });
});
