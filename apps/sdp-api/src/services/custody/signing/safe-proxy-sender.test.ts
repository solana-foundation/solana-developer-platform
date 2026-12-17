import type { ProviderRequest } from "@sdp/custody/provider";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { SafeProxyErrorCode, SafeProxyProvider } from "@sdp/types/safe-proxy";
import { describe, expect, it } from "vitest";
import { runWithSystemDatabaseIdentity, runWithTenantDatabaseIdentity } from "@/db/identity";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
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
  const send = await inSandboxScope(() =>
    createCustodySender(env, {
      provider: "privy",
      credential: { mode: "byok", ref: CREDENTIAL_REF },
    })
  );
  const sending = send(WALLET_READ, new AbortController().signal);
  return { fetch, sending };
}

describe("custody provider requests through Safe Proxy", () => {
  it.each<[SafeProxyProvider, SdpEnvironment, ProviderRequest, string, string, string]>([
    [
      "privy",
      "sandbox",
      { method: "POST", path: "/wallets", body: { chain_type: "solana" }, idempotencyKey: "w-1" },
      "http://127.0.0.1:47901/privy/devnet/v1/wallets",
      "privy-idempotency-key",
      "w-1",
    ],
    [
      "fireblocks",
      "production",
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
    "sends a BYOK %s request created in a %s scope to that cluster's path, naming the credential version and the provider's idempotency key",
    async (provider, environment, request, url, keyHeader, key) => {
      const fetch = stubProviderFetch().mockResolvedValueOnce(fromProvider({ id: "created" }));
      const send = await runInClusterScope({ projectId: null, environment }, () =>
        createCustodySender(env, { provider, credential: { mode: "byok", ref: CREDENTIAL_REF } })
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
    const send = await inSandboxScope(() =>
      createCustodySender(env, { provider: "fireblocks", credential: { mode: "managed" } })
    );

    await send(WALLET_READ, new AbortController().signal);

    const sent = new Request(...required(fetch.mock.calls[0]));
    expect(sent.url).toBe("http://127.0.0.1:47901/fireblocks/devnet/wallets/wallet-1");
    expect(sent.headers.has("sdp-credential-ref")).toBe(false);
  });

  it("binds each sender to the tenant or the background job's wallet owner", async () => {
    const fetch = stubProviderFetch().mockImplementation(async () =>
      fromProvider({ id: "wallet-1" })
    );
    const sender = (organizationId?: string) =>
      inSandboxScope(() =>
        createCustodySender(env, {
          provider: "privy",
          credential: { mode: "managed" },
          organizationId,
        })
      );
    const senders = await Promise.all([
      runWithTenantDatabaseIdentity({ organizationId: "org_request" }, () => sender()),
      runWithSystemDatabaseIdentity("cron:policy", () => sender("org_wallet")),
      runWithSystemDatabaseIdentity("cron:platform", () => sender()),
    ]);
    for (const send of senders) await send(WALLET_READ, new AbortController().signal);
    expect(
      fetch.mock.calls.map((args) => new Request(...args).headers.get("sdp-organization-id"))
    ).toEqual(["org_request", "org_wallet", null]);
  });

  it("passes on the provider's own refusal as its answer", async () => {
    const { sending } = await sendByok(fromProvider({ error: "unauthorized" }, { status: 401 }));

    await expect(sending).resolves.toEqual({ status: 401, body: { error: "unauthorized" } });
  });

  it.each<[number, SafeProxyErrorCode]>([
    [401, "sdp_safe_proxy_unauthorized"],
    [403, "sdp_safe_proxy_caller_not_allowed"],
    [404, "sdp_safe_proxy_credential_not_found"],
    [413, "sdp_safe_proxy_payload_too_large"],
  ])(
    "reads Safe Proxy's own %i as refused before the provider, naming its code %s",
    async (status, code) => {
      const { sending } = await sendByok(Response.json({ error: code }, { status }));

      await expect(sending).rejects.toMatchObject({
        fault: { kind: "refused_by_proxy", proxyCode: code },
        httpStatus: status,
      });
    }
  );

  it.each([
    [
      "a code Safe Proxy does not define",
      () => Response.json({ error: "refused" }, { status: 404 }),
    ],
    ["a body that is not JSON", () => new Response("Not Found", { status: 404 })],
  ])("reads a refusal naming %s as refused with no code", async (_case, answer) => {
    const { sending } = await sendByok(answer());

    await expect(sending).rejects.toHaveProperty("fault", { kind: "refused_by_proxy" });
  });

  it("leaves a refusal whose body passes 64 KiB unsettled, even when it names a code", async () => {
    const { sending } = await sendByok(
      Response.json(
        { error: "sdp_safe_proxy_credential_unusable", padding: "x".repeat(64 * 1024) },
        { status: 404 }
      )
    );

    await expect(sending).rejects.toMatchObject({
      fault: { kind: "unreadable_answer" },
      httpStatus: 404,
    });
  });

  it("leaves a refusal whose body breaks mid-read unsettled", async () => {
    let pulls = 0;
    const breaking = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('{"error":'));
        else controller.error(new Error("connection reset"));
      },
    });
    const { sending } = await sendByok(new Response(breaking, { status: 404 }));

    await expect(sending).rejects.toThrow("connection reset");
  });

  it("distinguishes a catalogue failure before submission from a provider 503", async () => {
    const error = "sdp_safe_proxy_asset_catalogue_unavailable";
    const refused = await sendByok(Response.json({ error }, { status: 503 }));
    await expect(refused.sending).rejects.toMatchObject({
      fault: { kind: "refused_by_proxy", proxyCode: error },
      httpStatus: 503,
    });
    const provider = await sendByok(fromProvider({ error }, { status: 503 }));
    await expect(provider.sending).resolves.toEqual({ status: 503, body: { error } });
  });

  it.each([200, 502, 503, 504])(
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
  it("needs outbound addresses at startup only on Cloud Run", () => {
    expect(() => assertSafeProxyConfigured({ SDP_SAFE_PROXY_PORT: "8790" })).not.toThrow();
    const cloud = {
      K_SERVICE: "sdp-api",
      SAFE_PROXY_URL: "https://safe-proxy.test",
      SAFE_PROXY_CLOUD_RUN_AUDIENCE: "https://safe-proxy.test",
    };
    for (const value of [undefined, "192.0.2.10,invalid"]) {
      expect(() =>
        assertSafeProxyConfigured({ ...cloud, SAFE_PROXY_EGRESS_ADDRESSES: value })
      ).toThrow(/SAFE_PROXY_EGRESS_ADDRESSES/);
    }
    expect(() =>
      assertSafeProxyConfigured({ ...cloud, SAFE_PROXY_EGRESS_ADDRESSES: "192.0.2.10" })
    ).not.toThrow();
  });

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
