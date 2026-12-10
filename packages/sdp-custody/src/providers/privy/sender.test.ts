import { aroundEach, assert, describe, expect, it } from "vitest";
import { createPrivySender } from "#/providers/privy/sender";
import { inClusterScope } from "#/test/cluster-scope";
import { stubProviderFetch } from "#/test/provider-fetch";

describe("createPrivySender", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("sends each request to Privy authenticated with the app's ID and secret", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(Response.json({}));
    const send = createPrivySender({ appId: "app-123", appSecret: "secret" });

    await send(
      {
        method: "POST",
        path: "/wallets",
        body: { chain_type: "solana" },
        idempotencyKey: "sdp_install_cconn_1",
      },
      new AbortController().signal
    );

    const call = fetch.mock.lastCall;
    assert.isDefined(call);
    const fetched = new Request(...call);
    expect(fetched.url).toBe("https://api.privy.io/v1/wallets");
    expect(Object.fromEntries(fetched.headers)).toEqual({
      authorization: "Basic YXBwLTEyMzpzZWNyZXQ=",
      "content-type": "application/json",
      "privy-app-id": "app-123",
      "privy-idempotency-key": "sdp_install_cconn_1",
    });
    expect(await fetched.text()).toBe('{"chain_type":"solana"}');
  });
});
