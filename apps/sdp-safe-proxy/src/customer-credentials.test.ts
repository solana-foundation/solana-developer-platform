import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { it, type TestContext } from "node:test";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  type SafeProxyErrorCode,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { importSPKI, jwtVerify } from "jose";
import type { CredentialStore } from "@/credentials/store";
import { SERVED_CLUSTER, servedHost } from "@/test/helpers/clusters";
import {
  CREDENTIAL_ID,
  CUSTOMER_FIREBLOCKS,
  CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM,
  CUSTOMER_PRIVY,
  localFileStore,
  NO_DEADLINE,
  OTHER_CREDENTIAL_ID,
  VERSION_1,
  VERSION_2,
} from "@/test/helpers/credential-store";
import { createForwardApp, type ForwardRequest } from "@/test/helpers/forward-app";
import { offerOnlyManaged } from "@/test/helpers/release-channels";

const PATHS = {
  privy: `/privy/${SERVED_CLUSTER}/v1/wallets`,
  fireblocks: `/fireblocks/${SERVED_CLUSTER}/v1/vault/accounts_paged?namePrefix=vault-e74`,
} as const satisfies Record<SafeProxyProvider, string>;
const PAYLOADS = {
  privy: JSON.stringify(CUSTOMER_PRIVY),
  fireblocks: JSON.stringify(CUSTOMER_FIREBLOCKS),
} as const satisfies Record<SafeProxyProvider, string>;
const WITH_REF = { headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_1 } } as const;
const GENERATED_KEY = JSON.stringify({ apiSecretPem: CUSTOMER_FIREBLOCKS.apiSecretPem });
const API_KEY = "generated-key-user-q3t";

const SERVED_ASSET = CUSTODY_CLUSTER_CONFIG[SERVED_CLUSTER].fireblocks.nativeAsset;
const otherCluster = SOLANA_CLUSTERS.find(
  (cluster) => CUSTODY_CLUSTER_CONFIG[cluster].fireblocks.nativeAsset !== SERVED_ASSET
);
assert.ok(otherCluster, "every cluster names the same Fireblocks asset");
const OTHER_ASSET = CUSTODY_CLUSTER_CONFIG[otherCluster].fireblocks.nativeAsset;

async function customerApp(t: TestContext) {
  const { store, path } = await localFileStore(t);
  return { store, path, ...createForwardApp(t, { credentialStore: store }) };
}

const answerOf = async (response: Response) => ({
  status: response.status,
  fromProvider: response.headers.get(SAFE_PROXY_FROM_PROVIDER_HEADER),
  body: await response.text(),
});

it("authenticates Privy with the customer credential its ref names, ignoring keys beyond its auth", async (t) => {
  const forwardApp = await customerApp(t);
  const stored = { ...CUSTOMER_PRIVY, environment: "devnet" };
  await forwardApp.store.create(CREDENTIAL_ID, "privy", JSON.stringify(stored), NO_DEADLINE);
  const answer = await answerOf(await forwardApp.send(PATHS.privy, WITH_REF));

  assert.deepEqual(answer, { status: 200, fromProvider: "1", body: '{"id":"wallet-1"}' });
  assert.deepEqual(forwardApp.calls, [
    {
      url: `https://${servedHost("privy")}/v1/wallets`,
      method: "GET",
      headers: {
        authorization: "Basic Y3VzdF9hcHBfcjhtOmN1c3Qtc2VjcmV0LXI4bQ==",
        "privy-app-id": "cust_app_r8m",
      },
      body: null,
      redirect: "manual",
    },
  ]);
});

it("signs Fireblocks with the customer credential its ref names, stored with or without its cluster's asset", async (t) => {
  const forwardApp = await customerApp(t);
  const legacy = JSON.stringify({ ...CUSTOMER_FIREBLOCKS, assetId: SERVED_ASSET });
  await forwardApp.store.create(CREDENTIAL_ID, "fireblocks", PAYLOADS.fireblocks, NO_DEADLINE);
  await forwardApp.store.addVersion(CREDENTIAL_ID, legacy, NO_DEADLINE);
  await forwardApp.send(PATHS.fireblocks, WITH_REF);
  await forwardApp.send(PATHS.fireblocks, {
    headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_2 },
  });

  const publicKey = await importSPKI(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  assert.equal(forwardApp.calls.length, 2);
  for (const { headers } of forwardApp.calls) {
    assert.equal(headers["x-api-key"], "cust-fireblocks-r8m");
    const bearer = /^Bearer (\S+)$/.exec(headers.authorization);
    assert.ok(bearer, "the call carries a bearer token");
    const { payload } = await jwtVerify(bearer[1], publicKey);
    assert.equal(payload.sub, "cust-fireblocks-r8m");
  }
});

it("reads the customer credential on every request, so a disabled version stops the next one", async (t) => {
  const forwardApp = await customerApp(t);
  await forwardApp.store.create(CREDENTIAL_ID, "privy", PAYLOADS.privy, NO_DEADLINE);
  const first = await forwardApp.send(PATHS.privy, WITH_REF);
  await forwardApp.store.changeVersionState(CREDENTIAL_ID, 1, "disabled", NO_DEADLINE);
  const second = await answerOf(await forwardApp.send(PATHS.privy, WITH_REF));

  assert.equal(first.status, 200);
  assert.deepEqual(second, {
    status: 403,
    fromProvider: null,
    body: '{"error":"sdp_safe_proxy_credential_not_found"}',
  });
  assert.equal(forwardApp.calls.length, 1);
});

it("logs the credential id and version its ref names", async (t) => {
  const forwardApp = await customerApp(t);
  await forwardApp.store.create(CREDENTIAL_ID, "privy", PAYLOADS.privy, NO_DEADLINE);
  await forwardApp.store.addVersion(CREDENTIAL_ID, PAYLOADS.privy, NO_DEADLINE);
  await forwardApp.send(PATHS.privy, {
    headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_2 },
  });

  assert.deepEqual(
    forwardApp.logged.map(({ status, credential_id, credential_version }) => ({
      status,
      credential_id,
      credential_version,
    })),
    [{ status: 200, credential_id: CREDENTIAL_ID, credential_version: 2 }]
  );
});

const refusals: {
  name: string;
  path: string;
  request: ForwardRequest;
  arrange: (store: CredentialStore, path: string) => Promise<void>;
  status: number;
  error: SafeProxyErrorCode;
  storeCause: string | null;
}[] = [
  {
    name: "a Fireblocks version holding only the CSR key",
    path: PATHS.fireblocks,
    request: WITH_REF,
    arrange: async (store) => {
      const keyOnly = { apiSecretPem: CUSTOMER_FIREBLOCKS.apiSecretPem };
      await store.create(CREDENTIAL_ID, "fireblocks", JSON.stringify(keyOnly), NO_DEADLINE);
    },
    status: 403,
    error: "sdp_safe_proxy_credential_unusable",
    storeCause: null,
  },
  {
    name: "a Fireblocks credential stored for another cluster's asset",
    path: PATHS.fireblocks,
    request: WITH_REF,
    arrange: async (store) => {
      const stored = JSON.stringify({ ...CUSTOMER_FIREBLOCKS, assetId: OTHER_ASSET });
      await store.create(CREDENTIAL_ID, "fireblocks", stored, NO_DEADLINE);
    },
    status: 403,
    error: "sdp_safe_proxy_credential_unusable",
    storeCause: null,
  },
  {
    name: "a Privy credential on a Fireblocks path",
    path: PATHS.fireblocks,
    request: WITH_REF,
    arrange: async (store) => {
      await store.create(CREDENTIAL_ID, "privy", PAYLOADS.privy, NO_DEADLINE);
    },
    status: 403,
    error: "sdp_safe_proxy_credential_unusable",
    storeCause: null,
  },
  {
    name: "a ref the store does not hold",
    path: PATHS.privy,
    request: WITH_REF,
    arrange: async () => {},
    status: 403,
    error: "sdp_safe_proxy_credential_not_found",
    storeCause: null,
  },
  {
    name: "a ref outside the store's project",
    path: PATHS.privy,
    request: {
      headers: { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: VERSION_1.replace("sdp-test-", "other-") },
    },
    arrange: async (store) => {
      await store.create(CREDENTIAL_ID, "privy", PAYLOADS.privy, NO_DEADLINE);
    },
    status: 403,
    error: "sdp_safe_proxy_credential_ref_invalid",
    storeCause: null,
  },
  {
    name: "a store that cannot be read",
    path: PATHS.privy,
    request: WITH_REF,
    arrange: (_, path) => rm(path),
    status: 503,
    error: "sdp_safe_proxy_credential_store_unavailable",
    storeCause: "file read",
  },
  {
    name: "a caller not on the endpoint, before reading the store",
    path: PATHS.privy,
    request: { ...WITH_REF, token: "cron" },
    arrange: (_, path) => rm(path),
    status: 403,
    error: "sdp_safe_proxy_caller_not_allowed",
    storeCause: null,
  },
];
for (const { name, path, request, arrange, status, error, storeCause } of refusals) {
  it(`answers ${status} to a customer credential ref with ${name}, and reaches no provider`, async (t) => {
    const forwardApp = await customerApp(t);
    await arrange(forwardApp.store, forwardApp.path);
    assert.deepEqual(await answerOf(await forwardApp.send(path, request)), {
      status,
      fromProvider: null,
      body: JSON.stringify({ error }),
    });
    assert.equal(forwardApp.calls.length, 0);
    assert.deepEqual(
      forwardApp.logged.map((line) => line.store_cause),
      [storeCause]
    );
  });
}

it("checks the release channel for a customer credential, not the platform's, and logs which one each call used", async (t) => {
  const releaseChannel = offerOnlyManaged(t, "privy");
  const { store } = await localFileStore(t);
  const forwardApp = createForwardApp(t, { releaseChannel, credentialStore: store });
  await store.create(CREDENTIAL_ID, "privy", PAYLOADS.privy, NO_DEADLINE);

  assert.deepEqual(
    [
      await answerOf(await forwardApp.send(PATHS.privy, WITH_REF)),
      (await forwardApp.send(PATHS.privy)).status,
    ],
    [
      {
        status: 403,
        fromProvider: null,
        body: '{"error":"sdp_safe_proxy_provider_not_in_release_channel"}',
      },
      200,
    ]
  );
  assert.equal(forwardApp.calls.length, 1);
  assert.deepEqual(
    forwardApp.logged.map(({ custody_mode, status }) => [custody_mode, status]),
    [
      ["byok", 403],
      ["managed", 200],
    ]
  );
});

it("signs a vault listing with a generated key and the API key its header names, passing neither header on", async (t) => {
  const forwardApp = await customerApp(t);
  await forwardApp.store.create(CREDENTIAL_ID, "fireblocks", GENERATED_KEY, NO_DEADLINE);
  const answer = await answerOf(
    await forwardApp.send(PATHS.fireblocks, {
      headers: { ...WITH_REF.headers, [SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER]: API_KEY },
    })
  );

  assert.deepEqual(answer, { status: 200, fromProvider: "1", body: '{"id":"wallet-1"}' });
  assert.equal(forwardApp.calls.length, 1);
  const [{ headers }] = forwardApp.calls;
  const { authorization, ...forwarded } = headers;
  assert.deepEqual(forwarded, { "x-api-key": API_KEY });
  const bearer = /^Bearer (\S+)$/.exec(authorization);
  assert.ok(bearer, "the call carries a bearer token");
  const publicKey = await importSPKI(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  assert.equal((await jwtVerify(bearer[1], publicKey)).payload.sub, API_KEY);
  assert.equal(JSON.stringify(forwardApp.logged).includes(API_KEY), false);
});

it("refuses an API key header beside anything but a generated key on a vault listing, and reaches no provider", async (t) => {
  const forwardApp = await customerApp(t);
  await forwardApp.store.create(CREDENTIAL_ID, "fireblocks", GENERATED_KEY, NO_DEADLINE);
  const whole = await forwardApp.store.create(
    OTHER_CREDENTIAL_ID,
    "fireblocks",
    PAYLOADS.fireblocks,
    NO_DEADLINE
  );
  const send = async (path: string, headers: Record<string, string>) =>
    answerOf(await forwardApp.send(path, { headers }));
  const apiKey = { [SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER]: API_KEY };
  const ref = (version: string) => ({ [SAFE_PROXY_CREDENTIAL_REF_HEADER]: version });
  const refused = (error: SafeProxyErrorCode, status: number) => ({
    status,
    fromProvider: null,
    body: JSON.stringify({ error }),
  });

  assert.deepEqual(
    [
      await send(`/fireblocks/${SERVED_CLUSTER}/v1/vault/accounts/0`, {
        ...ref(VERSION_1),
        ...apiKey,
      }),
      await send(PATHS.fireblocks, apiKey),
      await send(PATHS.fireblocks, { ...ref(whole), ...apiKey }),
      await send(PATHS.fireblocks, {
        ...ref(VERSION_1),
        [SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER]: "k".repeat(4097),
      }),
    ],
    [
      refused("sdp_safe_proxy_api_key_header_not_allowed", 403),
      refused("sdp_safe_proxy_api_key_header_not_allowed", 403),
      refused("sdp_safe_proxy_api_key_header_not_allowed", 403),
      refused("sdp_safe_proxy_invalid_request", 400),
    ]
  );
  assert.equal(forwardApp.calls.length, 0);
});
