import type { ProviderRequest } from "@sdp/custody/provider";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { fromProvider } from "@/test/helpers/safe-proxy";
import { createCustodySender } from "./custody-sender";
import { assertSafeProxyConfigured } from "./safe-proxy-sender";

const CREDENTIAL_REF = "projects/sdp-test/secrets/pcred_1/versions/3";
const WALLET_READ: ProviderRequest = { method: "GET", path: "/wallets/wallet-1" };

/** Sends a wallet read under a BYOK credential, with fetch answering `answer`. */
async function sendByok(answer: Response) {
  const fetch = stubProviderFetch().mockResolvedValueOnce(answer);
  const send = await createCustodySender(
    env,
    { provider: "privy", credential: { mode: "byok", ref: CREDENTIAL_REF } },
    "devnet"
  );
  const sending = send(WALLET_READ, new AbortController().signal);
  return { fetch, sending };
}

describe("custody provider requests through Safe Proxy", () => {
  it.each<[SafeProxyProvider, SolanaCluster, ProviderRequest, string, string, string]>([
    [
      "privy",
      "devnet",
      { method: "POST", path: "/wallets", body: { chain_type: "solana" }, idempotencyKey: "w-1" },
      "http://127.0.0.1:47901/privy/devnet/v1/wallets",
      "privy-idempotency-key",
      "w-1",
    ],
    [
      "fireblocks",
      "mainnet-beta",
      {
        method: "POST",
        path: "/v1/transactions",
        body: { operation: "PROGRAM_CALL" },
        idempotencyKey: "sdp-proposal-6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
      },
      "http://127.0.0.1:47901/fireblocks/mainnet-beta/v1/transactions",
      "Idempotency-Key",
      "a10c76b5880dd29931e729afa7d2d271232e2908",
    ],
  ])(
    "sends a BYOK %s request on %s to its path, naming the credential version and the provider's idempotency key",
    async (provider, cluster, request, url, keyHeader, key) => {
      const fetch = stubProviderFetch().mockResolvedValueOnce(fromProvider({ id: "created" }));
      const send = await createCustodySender(
        env,
        { provider, credential: { mode: "byok", ref: CREDENTIAL_REF } },
        cluster
      );

      await expect(send(request, new AbortController().signal)).resolves.toEqual({
        status: 200,
        body: { id: "created" },
      });

      const sent = new Request(...required(fetch.mock.calls[0]));
      expect(sent.url).toBe(url);
      expect(sent.method).toBe("POST");
      expect(await sent.json()).toEqual(request.body);
      expect(sent.headers.get("sdp-credential-ref")).toBe(CREDENTIAL_REF);
      expect(sent.headers.get(keyHeader)).toBe(key);
      expect(sent.headers.get("x-safe-proxy-local-caller")).toBe("cron");
    }
  );

  it("sends a Managed request under the deployment's credential, naming none", async () => {
    const fetch = stubProviderFetch().mockResolvedValueOnce(fromProvider({ id: "wallet-1" }));
    const send = await createCustodySender(
      env,
      { provider: "fireblocks", credential: { mode: "managed" } },
      "devnet"
    );

    await send(WALLET_READ, new AbortController().signal);

    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(sent.url).toBe("http://127.0.0.1:47901/fireblocks/devnet/wallets/wallet-1");
    expect(sent.headers.has("sdp-credential-ref")).toBe(false);
  });

  it("passes on the provider's own refusal as its answer", async () => {
    const { sending } = await sendByok(fromProvider({ error: "unauthorized" }, { status: 401 }));

    await expect(sending).resolves.toEqual({ status: 401, body: { error: "unauthorized" } });
  });

  it.each([401, 403, 404, 413])(
    "reads Safe Proxy's own %i as refused before the provider",
    async (status) => {
      const { sending } = await sendByok(Response.json({ error: "refused" }, { status }));

      await expect(sending).rejects.toMatchObject({
        fault: { kind: "refused_by_proxy" },
        httpStatus: status,
      });
    }
  );

  it.each([200, 502, 504])(
    "reads any other answer of Safe Proxy's own, %i, as none",
    async (status) => {
      const { sending } = await sendByok(Response.json({ ok: true }, { status }));

      await expect(sending).rejects.toMatchObject({
        fault: { kind: "no_answer" },
        httpStatus: status,
      });
    }
  );
});

describe("assertSafeProxyConfigured", () => {
  it.each([
    ["off Cloud Run without a port", { SDP_SAFE_PROXY_PORT: undefined }, /SDP_SAFE_PROXY_PORT/],
    [
      "off Cloud Run with a port out of range",
      { SDP_SAFE_PROXY_PORT: "70000" },
      /SDP_SAFE_PROXY_PORT/,
    ],
    [
      "on Cloud Run without a URL",
      { K_SERVICE: "sdp-api", SAFE_PROXY_CLOUD_RUN_AUDIENCE: "https://safe-proxy.test" },
      /SAFE_PROXY_URL/,
    ],
    [
      "on Cloud Run without an audience",
      { K_SERVICE: "sdp-api", SAFE_PROXY_URL: "https://safe-proxy.test" },
      /SAFE_PROXY_CLOUD_RUN_AUDIENCE/,
    ],
  ])("refuses to start %s", (_case, settings, message) => {
    expect(() => assertSafeProxyConfigured(settings)).toThrow(message);
  });
});
