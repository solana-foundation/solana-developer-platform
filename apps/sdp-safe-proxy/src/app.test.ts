import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  SAFE_PROXY_LOCAL_CALLER_HEADER,
  SAFE_PROXY_ORGANIZATION_HEADER,
  type SafeProxyErrorCode,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import { importSPKI, jwtVerify } from "jose";
import { deployment } from "@/deployment";
import { localCaller } from "@/middleware";
import type { ProviderCredentials } from "@/provider-auth";
import { SERVED_CLUSTER, servedHost } from "@/test/helpers/clusters";
import {
  CREDENTIAL_ID,
  CUSTOMER_PRIVY,
  localFileStore,
  NO_DEADLINE,
  VERSION_1,
} from "@/test/helpers/credential-store";
import {
  DURABLE_NONCE_BODY,
  SIGN_ONLY_BODY,
  TRANSFER_BODY,
} from "@/test/helpers/fireblocks-bodies";
import {
  createForwardApp,
  FIREBLOCKS_PUBLIC_KEY_PEM,
  type ForwardAppOptions,
  type ForwardRequest,
  type LoggedLine,
  PLATFORM_CREDENTIALS,
} from "./test/helpers/forward-app";
import { channelOfferingOne } from "./test/helpers/release-channels";

const PRIVY_BASE = `/privy/${SERVED_CLUSTER}`;
const FIREBLOCKS_BASE = `/fireblocks/${SERVED_CLUSTER}`;
const WALLETS = `${PRIVY_BASE}/v1/wallets`;
const VAULTS = `${FIREBLOCKS_BASE}/v1/vault/accounts_paged?namePrefix=vault-e74`;

const FAILING_CREDENTIALS = {
  privy: PLATFORM_CREDENTIALS.privy,
  get fireblocks(): never {
    throw new Error("credential read failed peer-f85");
  },
} satisfies ProviderCredentials;

const errorBody = (error: SafeProxyErrorCode) => JSON.stringify({ error });

const answerOf = async (response: Response) => ({
  status: response.status,
  fromProvider: response.headers.get(SAFE_PROXY_FROM_PROVIDER_HEADER),
  body: await response.text(),
});

const ownAnswers: [
  string,
  number,
  SafeProxyErrorCode,
  string,
  ForwardRequest?,
  ForwardAppOptions?,
][] = [
  ["a forged identity token", 401, "sdp_safe_proxy_unauthorized", WALLETS, { token: "forged" }],
  [
    "no token, even naming a local caller",
    401,
    "sdp_safe_proxy_unauthorized",
    WALLETS,
    { token: null, headers: { [SAFE_PROXY_LOCAL_CALLER_HEADER]: "api" } },
  ],
  [
    "an unknown service account",
    403,
    "sdp_safe_proxy_caller_not_allowed",
    WALLETS,
    { token: "stranger" },
  ],
  [
    "a token while the identity keys cannot be read",
    503,
    "sdp_safe_proxy_caller_check_unavailable",
    WALLETS,
    {},
    { keys: () => Promise.reject(new Error("keys unreachable")) },
  ],
  [
    "a caller not on the endpoint",
    403,
    "sdp_safe_proxy_caller_not_allowed",
    WALLETS,
    { token: "cron" },
  ],
  ["an undeclared provider", 403, "sdp_safe_proxy_provider_not_allowed", "/acme/devnet/v1/wallets"],
  ["an unknown cluster", 403, "sdp_safe_proxy_cluster_not_allowed", "/privy/cluster-x9/v1/wallets"],
  ["an undeclared endpoint", 403, "sdp_safe_proxy_endpoint_not_allowed", `${PRIVY_BASE}/v1/users`],
  [
    "a body outside the body rule",
    403,
    "sdp_safe_proxy_body_not_allowed",
    `${PRIVY_BASE}/v1/wallets/wallet-d41/rpc`,
    { method: "POST", body: '{"method":"exportWallet"}' },
  ],
  [
    "a body over the size limit",
    413,
    "sdp_safe_proxy_payload_too_large",
    WALLETS,
    { method: "POST", body: "a".repeat(1024 * 1024 + 1) },
  ],
  ["a provider and cluster with no provider path", 404, "sdp_safe_proxy_not_found", PRIVY_BASE],
  ["a path naming no provider", 404, "sdp_safe_proxy_not_found", "/"],
  [
    "its own failure",
    500,
    "sdp_safe_proxy_internal",
    VAULTS,
    {},
    { credentials: FAILING_CREDENTIALS },
  ],
];
for (const [name, status, error, path, request, app] of ownAnswers) {
  it(`answers ${status} to ${name} and reaches no provider`, async (t) => {
    const forwardApp = createForwardApp(t, app);
    const answer = await answerOf(await forwardApp.send(path, request));
    assert.deepEqual(answer, { status, fromProvider: null, body: errorBody(error) });
    assert.equal(forwardApp.calls.length, 0);
  });
}

it("a mainnet deployment holding no platform credentials refuses devnet and platform custody before reading a credential, and forwards a customer's on mainnet", async (t) => {
  t.mock.property(deployment, "allowedClusters", ["mainnet-beta"]);
  const { store } = await localFileStore(t);
  await store.create(CREDENTIAL_ID, "privy", JSON.stringify(CUSTOMER_PRIVY), NO_DEADLINE);
  const reads = t.mock.method(store, "read");
  const { send, calls } = createForwardApp(t, {
    credentials: { fireblocks: null, privy: null },
    credentialStore: store,
  });
  const withRef = { headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_1 } };

  assert.deepEqual(
    [
      await answerOf(await send("/fireblocks/devnet/v1/vault/accounts/1", withRef)),
      await answerOf(await send("/privy/mainnet-beta/v1/wallets")),
      await answerOf(await send("/privy/mainnet-beta/v1/wallets", withRef)),
    ],
    [
      { status: 403, fromProvider: null, body: errorBody("sdp_safe_proxy_cluster_not_allowed") },
      {
        status: 403,
        fromProvider: null,
        body: errorBody("sdp_safe_proxy_custody_mode_not_allowed_on_cluster"),
      },
      { status: 200, fromProvider: "1", body: '{"id":"wallet-1"}' },
    ]
  );
  assert.deepEqual(
    calls.map(({ url }) => url),
    ["https://api.privy.io/v1/wallets"]
  );
  assert.equal(reads.mock.callCount(), 1);
});

it("a local proxy takes a caller only on its loopback address, by the name it gives", async (t) => {
  const local = createForwardApp(t, { caller: localCaller({ hostname: "127.0.0.1", port: 8791 }) });
  const answers = [];
  for (const [host, caller] of [
    ["127.0.0.1:8791", "api"],
    ["127.0.0.1:8791", "cron"],
    ["localhost:8791", "api"],
    ["127.0.0.1:8791", "admin"],
  ]) {
    const headers = { host, [SAFE_PROXY_LOCAL_CALLER_HEADER]: caller };
    answers.push(await answerOf(await local.send(WALLETS, { token: null, headers })));
  }

  assert.deepEqual(answers, [
    { status: 200, fromProvider: "1", body: '{"id":"wallet-1"}' },
    { status: 403, fromProvider: null, body: errorBody("sdp_safe_proxy_caller_not_allowed") },
    { status: 401, fromProvider: null, body: errorBody("sdp_safe_proxy_unauthorized") },
    { status: 401, fromProvider: null, body: errorBody("sdp_safe_proxy_unauthorized") },
  ]);
  assert.equal(local.calls.length, 1);
});

it("sends the provider only its declared headers and the platform's Privy auth", async (t) => {
  const forwardApp = createForwardApp(t);
  await forwardApp.send(WALLETS, {
    method: "POST",
    body: '{"chain_type": "solana", "note": "é"}',
    headers: {
      "privy-idempotency-key": "idem-5e2",
      "privy-app-id": "caller-app",
      "x-api-key": "caller-key",
      cookie: "session=abc",
      "content-type": "text/plain",
    },
  });

  assert.deepEqual(forwardApp.calls, [
    {
      url: `https://${servedHost("privy")}/v1/wallets`,
      method: "POST",
      headers: {
        authorization: "Basic YXBwXzdrMjpzw6ljcmV0",
        "content-type": "application/json",
        "privy-app-id": "app_7k2",
        "privy-idempotency-key": "idem-5e2",
      },
      body: '{"chain_type": "solana", "note": "é"}',
      redirect: "manual",
    },
  ]);
});

it("signs the Fireblocks target and body exactly as sent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_750 });
  const forwardApp = createForwardApp(t);
  await forwardApp.send(`${FIREBLOCKS_BASE}/v1/vault/accounts_paged?namePrefix=vault-e74&limit=5`);
  await forwardApp.send(`${FIREBLOCKS_BASE}/v1/transactions`, {
    method: "POST",
    body: TRANSFER_BODY,
  });

  const publicKey = await importSPKI(FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  const sent = await Promise.all(
    forwardApp.calls.map(async ({ url, body, headers: { authorization, ...headers } }) => {
      const bearer = /^Bearer (\S+)$/.exec(authorization);
      assert.ok(bearer, "the call carries a bearer token");
      const { nonce, ...claims } = (await jwtVerify(bearer[1], publicKey)).payload;
      return { url, body, headers, claims, nonce: String(nonce) };
    })
  );

  assert.notEqual(sent[0].nonce, sent[1].nonce);
  const claims = { sub: "fireblocks-key-k4w", iat: 1_800_000_000, exp: 1_800_000_030 };
  assert.deepEqual(
    sent.map(({ nonce, ...call }) => call),
    [
      {
        url: `https://${servedHost("fireblocks")}/v1/vault/accounts_paged?namePrefix=vault-e74&limit=5`,
        body: null,
        headers: { "x-api-key": "fireblocks-key-k4w" },
        claims: {
          ...claims,
          uri: "/v1/vault/accounts_paged?namePrefix=vault-e74&limit=5",
          bodyHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        },
      },
      {
        url: `https://${servedHost("fireblocks")}/v1/transactions`,
        body: TRANSFER_BODY,
        headers: { "content-type": "application/json", "x-api-key": "fireblocks-key-k4w" },
        claims: {
          ...claims,
          uri: "/v1/transactions",
          bodyHash: createHash("sha256").update(TRANSFER_BODY).digest("hex"),
        },
      },
    ]
  );
});

it("sends Fireblocks the idempotency key of a program call and of a transfer", async (t) => {
  const forwardApp = createForwardApp(t);
  for (const body of [SIGN_ONLY_BODY, DURABLE_NONCE_BODY, TRANSFER_BODY]) {
    const headers = { "idempotency-key": "idem-3c8" };
    await forwardApp.send(`${FIREBLOCKS_BASE}/v1/transactions`, { method: "POST", body, headers });
  }

  const sent = { "content-type": "application/json", "x-api-key": "fireblocks-key-k4w" };
  assert.deepEqual(
    forwardApp.calls.map(({ headers: { authorization, ...headers } }) => headers),
    [
      { ...sent, "idempotency-key": "idem-3c8" },
      { ...sent, "idempotency-key": "idem-3c8" },
      { ...sent, "idempotency-key": "idem-3c8" },
    ]
  );
});

it("passes back the provider's status, body and content type, marked as the provider's", async (t) => {
  const forwardApp = createForwardApp(t, {
    answer: () =>
      new Response(errorBody("sdp_safe_proxy_caller_not_allowed"), {
        status: 403,
        headers: {
          "content-type": "application/problem+json",
          "set-cookie": "session=provider-7a2",
          "x-request-id": "provider-req-9f1",
          [SAFE_PROXY_FROM_PROVIDER_HEADER]: "0",
        },
      }),
  });
  const response = await forwardApp.send(WALLETS);

  assert.deepEqual(
    {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    },
    {
      status: 403,
      headers: {
        "content-type": "application/problem+json",
        [SAFE_PROXY_FROM_PROVIDER_HEADER]: "1",
        "x-request-id": "req-7d1",
      },
      body: errorBody("sdp_safe_proxy_caller_not_allowed"),
    }
  );
});

it("answers 502 when the provider call fails after it was sent", async (t) => {
  const forwardApp = createForwardApp(t, {
    answer: () => Promise.reject(new TypeError("fetch failed")),
  });
  assert.deepEqual(await answerOf(await forwardApp.send(WALLETS)), {
    status: 502,
    fromProvider: null,
    body: errorBody("sdp_safe_proxy_provider_unreachable"),
  });
  assert.equal(forwardApp.calls.length, 1);
});

type Written = Omit<LoggedLine, "level" | "severity" | "event" | "message">;
const written = (level: LoggedLine["level"], severity: string, line: Written): LoggedLine => {
  const event = "sdp_safe_proxy_request";
  return { level, severity, event, message: event, ...line };
};
const NO_CREDENTIAL = { credential_id: null, credential_version: null } as const;

it("logs startup refusals with their request IDs and leaves health probes out", async (t) => {
  let ready = false;
  const proxy = createForwardApp(t, {
    isReady: () => ready,
    keys: () => Promise.reject(new Error("keys unreachable")),
  });
  assert.equal((await proxy.send("/health", { token: null })).status, 200);
  assert.equal((await proxy.send("/health/ready", { token: null })).status, 503);
  assert.deepEqual(proxy.logged, []);

  const expectRefusal = async (path: string, requestId: string) => {
    const response = await proxy.send(path, { headers: { "x-request-id": requestId } });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-request-id"), requestId);
    assert.deepEqual(await response.json(), { error: "sdp_safe_proxy_caller_check_unavailable" });
  };
  await expectRefusal(WALLETS, "req-forward");
  await expectRefusal("/credentials/test/versions", "req-credentials");

  // A failed key lookup after startup must produce the same request event.
  ready = true;
  await expectRefusal(WALLETS, "req-key-lookup");
  assert.deepEqual(
    proxy.logged,
    ["req-forward", "req-credentials", "req-key-lookup"].map((requestId) =>
      written("error", "ERROR", {
        request_id: requestId,
        organization_id: null,
        caller: null,
        provider: null,
        cluster: null,
        endpoint: null,
        custody_mode: null,
        resource: null,
        ...NO_CREDENTIAL,
        error: "sdp_safe_proxy_caller_check_unavailable",
        store_cause: null,
        status: 503,
      })
    )
  );
  assert.equal(proxy.calls.length, 0);
});

it("logs the request id, the cluster, the endpoint's pattern, the custody mode, the resource it names and the outcome at its severity, never a path, body, secret or token", async (t) => {
  const forwardApp = createForwardApp(t, {
    answer: () => new Response('{"signed":"resp-body-c63"}'),
    credentials: FAILING_CREDENTIALS,
  });
  await forwardApp.send(`${PRIVY_BASE}/v1/wallets/wallet-d41/rpc`, {
    method: "POST",
    body: '{"method":"signTransaction","params":{"transaction":"tx-body-b52"}}',
  });
  await forwardApp.send(WALLETS, { token: "cron" });
  await forwardApp.send("/");
  const badlyShaped = "req 7d1 tx-body-b52";
  const replaced = await forwardApp.send(VAULTS, { headers: { "x-request-id": badlyShaped } });
  const replacedId = replaced.headers.get("x-request-id");
  assert.ok(replacedId, "the proxy's own error carries a request id");
  assert.notEqual(replacedId, badlyShaped);

  assert.deepEqual(forwardApp.logged, [
    written("info", "INFO", {
      request_id: "req-7d1",
      organization_id: null,
      caller: "api",
      provider: "privy",
      cluster: SERVED_CLUSTER,
      endpoint: "POST /v1/wallets/{wallet}/rpc",
      custody_mode: "managed",
      resource: { wallet: "wallet-d41" },
      ...NO_CREDENTIAL,
      error: null,
      store_cause: null,
      status: 200,
    }),
    written("warn", "WARNING", {
      request_id: "req-7d1",
      organization_id: null,
      caller: "cron",
      provider: "privy",
      cluster: SERVED_CLUSTER,
      endpoint: "GET /v1/wallets",
      custody_mode: "managed",
      resource: {},
      ...NO_CREDENTIAL,
      error: "sdp_safe_proxy_caller_not_allowed",
      store_cause: null,
      status: 403,
    }),
    written("warn", "WARNING", {
      request_id: "req-7d1",
      organization_id: null,
      caller: null,
      provider: null,
      cluster: null,
      endpoint: null,
      custody_mode: null,
      resource: null,
      ...NO_CREDENTIAL,
      error: "sdp_safe_proxy_not_found",
      store_cause: null,
      status: 404,
    }),
    written("error", "ERROR", {
      request_id: replacedId,
      organization_id: null,
      caller: "api",
      provider: "fireblocks",
      cluster: SERVED_CLUSTER,
      endpoint: "GET /v1/vault/accounts_paged",
      custody_mode: "managed",
      resource: {},
      ...NO_CREDENTIAL,
      error: "Error",
      store_cause: null,
      status: 500,
    }),
  ]);
});

it("attributes only authenticated requests and keeps the organization inside Safe Proxy", async (t) => {
  const app = createForwardApp(t);
  const organizationId = "org_6934322b-f789-4bdd-81bc-64c5396c3297";
  const headers = { [SAFE_PROXY_ORGANIZATION_HEADER]: organizationId };
  await app.send(WALLETS, { headers });
  await app.send(WALLETS, { headers, token: "forged" });
  await app.send(WALLETS, { headers: { [SAFE_PROXY_ORGANIZATION_HEADER]: "org_1, secret" } });
  await app.send(WALLETS, { headers, token: "cron" });
  assert.deepEqual(
    app.logged.map((line) => line.organization_id),
    [organizationId, null, null, organizationId]
  );
  assert.equal(app.calls.length, 2);
  for (const call of app.calls)
    assert.equal(call.headers[SAFE_PROXY_ORGANIZATION_HEADER], undefined);
});

const ALLOWED_ENDPOINTS = {
  fireblocks: { path: VAULTS, endpoint: "GET /v1/vault/accounts_paged" },
  privy: { path: WALLETS, endpoint: "GET /v1/wallets" },
} as const satisfies Record<SafeProxyProvider, { path: string; endpoint: string }>;

it("refuses a provider outside the release channel on any cluster and still forwards one inside it", async (t) => {
  const { releaseChannel, offered, refused } = channelOfferingOne();
  const forwardApp = createForwardApp(t, { releaseChannel });
  const refusedPath = ALLOWED_ENDPOINTS[refused].path;
  const answers = [
    await answerOf(await forwardApp.send(refusedPath)),
    await answerOf(await forwardApp.send(ALLOWED_ENDPOINTS[offered].path)),
    await answerOf(await forwardApp.send(refusedPath.replace(SERVED_CLUSTER, "mainnet-beta"))),
  ];

  const error = "sdp_safe_proxy_provider_not_in_release_channel";
  assert.deepEqual(answers, [
    { status: 403, fromProvider: null, body: errorBody(error) },
    { status: 200, fromProvider: "1", body: '{"id":"wallet-1"}' },
    { status: 403, fromProvider: null, body: errorBody(error) },
  ]);
  assert.equal(forwardApp.calls.length, 1);
  const [refusal] = forwardApp.logged;
  assert.deepEqual(
    { severity: refusal.severity, provider: refusal.provider, endpoint: refusal.endpoint },
    { severity: "WARNING", provider: refused, endpoint: ALLOWED_ENDPOINTS[refused].endpoint }
  );
});
