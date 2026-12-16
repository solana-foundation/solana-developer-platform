import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { it, type TestContext } from "node:test";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import { SAFE_PROXY_PROVIDERS, type SafeProxyProvider } from "@sdp/types/safe-proxy";
import { importSPKI, jwtVerify } from "jose";
import { z } from "zod";
import { logger } from "@/logger";
import { authHeaders, type PlatformCredentials } from "@/provider-auth";
import { SERVED_CLUSTER } from "@/test/helpers/clusters";
import {
  CUSTOMER_FIREBLOCKS,
  CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM,
  CUSTOMER_PRIVY,
  NO_DEADLINE,
  STORE_LOCATION,
  storeAnswer,
} from "@/test/helpers/credential-store";
import { FIREBLOCKS_PUBLIC_KEY_PEM, PLATFORM_CREDENTIALS } from "@/test/helpers/forward-app";
import { channelOfferingOne, EVERY_PROVIDER_CHANNEL } from "@/test/helpers/release-channels";
import { fakeSecretManager } from "@/test/helpers/secret-manager";
import { useSetting } from "@/test/helpers/settings";
import {
  checkPlatformCredentials,
  isRetryablePlatformRead,
  loadPlatformCredentials,
  type PlatformPins,
  readPlatformPins,
} from "./platform";
import { createPinnedSecretReader } from "./secret-manager";

const PIN_SETTINGS = {
  fireblocks: "SAFE_PROXY_PLATFORM_FIREBLOCKS_SECRET_VERSION",
  privy: "SAFE_PROXY_PLATFORM_PRIVY_SECRET_VERSION",
} as const satisfies Record<SafeProxyProvider, string>;
const PROJECT = STORE_LOCATION.projectId;

it("reads the pinned version of each provider its release channel runs managed", (t) => {
  useSetting(t, "SDP_RELEASE_CHANNEL", EVERY_PROVIDER_CHANNEL);
  useSetting(t, PIN_SETTINGS.fireblocks, `projects/${PROJECT}/secrets/sdp-platform-fb/versions/3`);
  useSetting(t, PIN_SETTINGS.privy, `projects/${PROJECT}/secrets/sdp-platform-privy/versions/12`);
  assert.deepEqual(readPlatformPins(PROJECT), {
    fireblocks: { projectId: PROJECT, secretId: "sdp-platform-fb", version: 3 },
    privy: { projectId: PROJECT, secretId: "sdp-platform-privy", version: 12 },
  });
});

it("reads no pin for a provider its release channel does not run managed", (t) => {
  const { releaseChannel, offered, refused } = channelOfferingOne();
  useSetting(t, "SDP_RELEASE_CHANNEL", releaseChannel);
  useSetting(t, PIN_SETTINGS[offered], `projects/${PROJECT}/secrets/sdp-platform-key/versions/7`);
  useSetting(t, PIN_SETTINGS[refused], undefined);
  assert.deepEqual(readPlatformPins(PROJECT), {
    [offered]: { projectId: PROJECT, secretId: "sdp-platform-key", version: 7 },
    [refused]: null,
  });
});

const refusedPins = [
  ["in another project", "projects/other-project/secrets/sdp-platform-privy/versions/12"],
  ["naming no version number", `projects/${PROJECT}/secrets/sdp-platform-privy/versions/latest`],
  ["that is missing", undefined],
] as const;
for (const [name, pin] of refusedPins) {
  it(`refuses a pin ${name}, naming only its setting`, (t) => {
    useSetting(t, "SDP_RELEASE_CHANNEL", EVERY_PROVIDER_CHANNEL);
    useSetting(
      t,
      PIN_SETTINGS.fireblocks,
      `projects/${PROJECT}/secrets/sdp-platform-fb/versions/3`
    );
    useSetting(t, PIN_SETTINGS.privy, pin);
    assert.throws(() => readPlatformPins(PROJECT), {
      message: "invalid settings: SAFE_PROXY_PLATFORM_PRIVY_SECRET_VERSION",
    });
  });
}

const enabled = (payload: string) => ({ state: "ENABLED", payload }) as const;
const pinOf = (secretId: string, version: number) => ({ projectId: PROJECT, secretId, version });

function pinnedSecretManager() {
  const google = fakeSecretManager(STORE_LOCATION);
  const reader = (fetch: typeof globalThis.fetch) =>
    createPinnedSecretReader({ projectNumber: google.projectNumber, fetch, now: Date.now });
  return { google, reader, read: reader(google.fetch) };
}

it("reads exactly the pinned version, answered under the project number", async () => {
  const { google, read } = pinnedSecretManager();
  google.holdSecret("sdp-platform-privy", [enabled("first"), enabled("second"), enabled("third")]);
  assert.deepEqual(await read(pinOf("sdp-platform-privy", 2), NO_DEADLINE), {
    kind: "readable",
    payload: "second",
  });
});

it("answers unreadable for a pinned version that is missing or not enabled", async () => {
  const { google, read } = pinnedSecretManager();
  google.holdSecret("sdp-platform-privy", [{ state: "DISABLED", payload: "first" }]);
  assert.deepEqual(
    [
      await read(pinOf("sdp-platform-privy", 1), NO_DEADLINE),
      await read(pinOf("sdp-platform-privy", 2), NO_DEADLINE),
      await read(pinOf("sdp-platform-other", 1), NO_DEADLINE),
    ],
    [{ kind: "unreadable" }, { kind: "unreadable" }, { kind: "unreadable" }]
  );
});

it("answers unavailable to another refusal or to an answer naming another version", async () => {
  const { google, reader, read } = pinnedSecretManager();
  google.holdSecret("sdp-platform-privy", [enabled("first"), enabled("second")]);
  const refusing = reader(async (input, init) =>
    String(input).endsWith(":access")
      ? Response.json({ error: { status: "INVALID_ARGUMENT" } }, { status: 400 })
      : google.fetch(input, init)
  );
  google.answerAccessAs(1);
  assert.deepEqual(
    [
      await storeAnswer(refusing(pinOf("sdp-platform-privy", 2), NO_DEADLINE)),
      await storeAnswer(read(pinOf("sdp-platform-privy", 2), NO_DEADLINE)),
    ],
    ["unavailable", "unavailable"]
  );
});

it("loads each pinned provider's credential with its secret id and version", async () => {
  const { google, read } = pinnedSecretManager();
  google.holdSecret("sdp-platform-privy", [enabled(JSON.stringify(CUSTOMER_PRIVY))]);
  google.holdSecret("sdp-platform-fb", [
    enabled("{}"),
    enabled(JSON.stringify(CUSTOMER_FIREBLOCKS)),
  ]);
  const pins = { privy: pinOf("sdp-platform-privy", 1), fireblocks: pinOf("sdp-platform-fb", 2) };
  const { privy, fireblocks } = await loadPlatformCredentials(pins, read, NO_DEADLINE);

  assert.deepEqual(privy, {
    credential: { provider: "privy", privy: CUSTOMER_PRIVY },
    key: { secretId: "sdp-platform-privy", version: 1 },
  });
  assert.ok(fireblocks, "the Fireblocks credential is loaded");
  assert.deepEqual(fireblocks.key, { secretId: "sdp-platform-fb", version: 2 });
  const { Authorization } = await authHeaders(fireblocks.credential, "/v1/vault/accounts", "");
  const bearer = /^Bearer (\S+)$/.exec(Authorization);
  assert.ok(bearer, "the credential signs a bearer token");
  const publicKey = await importSPKI(CUSTOMER_FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  assert.equal((await jwtVerify(bearer[1], publicKey)).payload.sub, CUSTOMER_FIREBLOCKS.apiKey);
});

const SERVED_ASSET = CUSTODY_CLUSTER_CONFIG[SERVED_CLUSTER].fireblocks.nativeAsset;
const SHORT_KEY = generateKeyPairSync("rsa", {
  modulusLength: 1024,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const unusable = (provider: SafeProxyProvider) => ({
  name: "Error",
  message: `platform credential unusable: ${provider} version 1`,
});

const loadFailures = [
  {
    name: "a disabled version",
    provider: "privy",
    held: { state: "DISABLED", payload: JSON.stringify(CUSTOMER_PRIVY) },
    error: { name: "Error", message: "platform credential unreadable: privy version 1" },
    retryable: false,
  },
  {
    name: "a Privy payload with a key beyond its auth",
    provider: "privy",
    held: enabled(JSON.stringify({ ...CUSTOMER_PRIVY, environment: "devnet" })),
    error: unusable("privy"),
    retryable: false,
  },
  {
    name: "a Fireblocks payload naming its asset",
    provider: "fireblocks",
    held: enabled(JSON.stringify({ ...CUSTOMER_FIREBLOCKS, assetId: SERVED_ASSET })),
    error: unusable("fireblocks"),
    retryable: false,
  },
  {
    name: "a Fireblocks key under 2048 bits",
    provider: "fireblocks",
    held: enabled(JSON.stringify({ ...CUSTOMER_FIREBLOCKS, apiSecretPem: SHORT_KEY })),
    error: unusable("fireblocks"),
    retryable: false,
  },
  {
    name: "a Secret Manager that cannot be reached",
    provider: "privy",
    held: null,
    error: { name: "CredentialStoreError", message: "credential store: unavailable" },
    retryable: true,
  },
] as const;
for (const { name, provider, held, error, retryable } of loadFailures) {
  it(`refuses to load ${name}, retrying only what Secret Manager could not answer`, async () => {
    const { google, read } = pinnedSecretManager();
    if (held === null) google.goDown();
    else google.holdSecret("sdp-platform-key", [held]);
    const pins: PlatformPins = { fireblocks: null, privy: null };
    pins[provider] = pinOf("sdp-platform-key", 1);
    const failure = await loadPlatformCredentials(pins, read, NO_DEADLINE).then(
      () => assert.fail("the load succeeded"),
      (thrown: unknown) => thrown
    );
    assert.ok(failure instanceof Error);
    assert.deepEqual(
      { name: failure.name, message: failure.message, retryable: isRetryablePlatformRead(failure) },
      { ...error, retryable }
    );
  });
}

interface CheckCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

const UncheckedLine = z.strictObject({
  severity: z.literal("WARNING"),
  provider: z.enum(SAFE_PROXY_PROVIDERS),
  credential_version: z.number(),
  cause: z.string(),
});

function platformCheck(t: TestContext, answer: () => Response | Promise<Response>) {
  const calls: CheckCall[] = [];
  const unchecked: (z.infer<typeof UncheckedLine> & { message: string })[] = [];
  t.mock.method(logger, "info", () => {});
  t.mock.method(logger, "warn", (fields: z.infer<typeof UncheckedLine>, message: string) => {
    unchecked.push({ ...UncheckedLine.parse(fields), message });
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    assert.ok(init, "the check carries its options");
    const headers = Object.fromEntries(new Headers(init.headers));
    calls.push({ url: String(input), method: String(init.method), headers });
    return answer();
  };
  const check = (credentials: PlatformCredentials) =>
    checkPlatformCredentials(credentials, 5_000, fetch);
  return { calls, unchecked, check };
}

const PRIVY_ONLY = { privy: PLATFORM_CREDENTIALS.privy, fireblocks: null } as const;

it("checks each platform credential with one signed GET to its provider, and passes on a 2xx", async (t) => {
  const { calls, unchecked, check } = platformCheck(t, () => Response.json({ data: [] }));
  await check(PLATFORM_CREDENTIALS);

  const byUrl = [...calls].sort((a, b) => a.url.localeCompare(b.url));
  assert.deepEqual(
    byUrl.map(({ url, method }) => ({ url, method })),
    [
      { url: "https://api.privy.io/v1/wallets?limit=1", method: "GET" },
      { url: "https://sandbox-api.fireblocks.io/v1/vault/accounts_paged?limit=1", method: "GET" },
    ]
  );
  const [privy, fireblocks] = byUrl;
  assert.deepEqual(privy.headers, {
    authorization: "Basic YXBwXzdrMjpzw6ljcmV0",
    "privy-app-id": "app_7k2",
  });
  const { authorization, ...fireblocksHeaders } = fireblocks.headers;
  assert.deepEqual(fireblocksHeaders, { "x-api-key": "fireblocks-key-k4w" });
  const bearer = /^Bearer (\S+)$/.exec(authorization);
  assert.ok(bearer, "the Fireblocks check carries a bearer token");
  const publicKey = await importSPKI(FIREBLOCKS_PUBLIC_KEY_PEM, "RS256");
  const { payload } = await jwtVerify(bearer[1], publicKey);
  assert.equal(payload.uri, "/v1/vault/accounts_paged?limit=1");
  assert.deepEqual(unchecked, []);
});

for (const status of [401, 403]) {
  it(`does not start when the provider answers the check ${status}`, async (t) => {
    const { check } = platformCheck(t, () => new Response(null, { status }));
    await assert.rejects(check(PRIVY_ONLY), {
      message: `platform credential refused: privy version 4 answered ${status}`,
    });
  });
}

const uncheckedAnswers = [
  ["302", () => new Response(null, { status: 302, headers: { location: "https://x.invalid" } })],
  ["429", () => new Response(null, { status: 429 })],
  ["503", () => new Response(null, { status: 503 })],
  ["no answer", () => Promise.reject(new TypeError("fetch failed"))],
] as const;
for (const [cause, answer] of uncheckedAnswers) {
  it(`starts and logs the credential unchecked when the check gets ${cause}`, async (t) => {
    const { calls, unchecked, check } = platformCheck(t, answer);
    await check(PRIVY_ONLY);
    assert.equal(calls.length, 1);
    assert.deepEqual(unchecked, [
      {
        severity: "WARNING",
        provider: "privy",
        credential_version: 4,
        cause,
        message: "sdp_safe_proxy_platform_credential_unchecked",
      },
    ]);
  });
}
