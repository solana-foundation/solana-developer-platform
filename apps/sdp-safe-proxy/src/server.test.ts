import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { channelOfferingOne, EVERY_PROVIDER_CHANNEL } from "./test/helpers/release-channels";

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));
const API_CALLER = "api-k4w@sdp-test.iam.gserviceaccount.com";
const SETTINGS = {
  K_SERVICE: "sdp-safe-proxy",
  K_REVISION: "sdp-safe-proxy-00042-k4w",
  SDP_BUILD_SHA: "k4w-build",
  PORT: "48791",
  SAFE_PROXY_ALLOWED_CLUSTERS: "devnet",
  SAFE_PROXY_PROVIDER_TIMEOUT_MS: "30000",
  SDP_RELEASE_CHANNEL: EVERY_PROVIDER_CHANNEL,
  SAFE_PROXY_AUDIENCE: "https://safe-proxy-k4w.a.run.app",
  SAFE_PROXY_API_CALLER: API_CALLER,
  SAFE_PROXY_CRON_CALLER: "cron-k4w@sdp-test.iam.gserviceaccount.com",
  SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: String(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS + 1),
  GCP_SECRET_MANAGER_PROJECT_ID: "sdp-k4w-project",
  GCP_SECRET_MANAGER_SECRET_PREFIX: "sdp-k4w-credentials",
};

type Settings = typeof SETTINGS & { SDP_SAFE_PROXY_PORT: string };

async function startupFailure(
  entry: "src/server.ts" | "src/local.ts",
  settings: Partial<Settings>
) {
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, ...SETTINGS, ...settings },
    stdio: ["ignore", "ignore", "pipe"],
    signal: AbortSignal.timeout(15_000),
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  assert.ok(!stderr.includes("k4w"), "stderr carries a setting's value");
  const failure = /^Error: (invalid settings: .*)$/m.exec(stderr);
  assert.ok(failure, "stderr names no settings");
  return failure[1];
}

it("on Cloud Run, does not start on a token age outside its bounds, naming only that setting", async () => {
  for (const seconds of [IDENTITY_TOKEN_REFETCH_AFTER_SECONDS, 3601]) {
    assert.equal(
      await startupFailure("src/server.ts", { SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: String(seconds) }),
      "invalid settings: SAFE_PROXY_MAX_TOKEN_AGE_SECONDS"
    );
  }
});

it("on Cloud Run, does not start with one account for both callers at either token age bound, naming only that setting", async () => {
  for (const seconds of [IDENTITY_TOKEN_REFETCH_AFTER_SECONDS + 1, 3600]) {
    assert.equal(
      await startupFailure("src/server.ts", {
        SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: String(seconds),
        SAFE_PROXY_CRON_CALLER: API_CALLER,
      }),
      "invalid settings: SAFE_PROXY_CRON_CALLER"
    );
  }
});

it("on Cloud Run, requires an explicit list of known clusters", async () => {
  for (const clusters of [undefined, "", "devnet,unknown"]) {
    assert.equal(
      await startupFailure("src/server.ts", { SAFE_PROXY_ALLOWED_CLUSTERS: clusters }),
      "invalid settings: SAFE_PROXY_ALLOWED_CLUSTERS"
    );
  }
});

it("does not start without a release channel, naming that setting", async () => {
  assert.equal(
    await startupFailure("src/server.ts", { SDP_RELEASE_CHANNEL: undefined }),
    "invalid settings: SDP_RELEASE_CHANNEL"
  );
});

const CREDENTIAL_SETTINGS = {
  fireblocks: "invalid settings: FIREBLOCKS_API_KEY, FIREBLOCKS_API_SECRET",
  privy: "invalid settings: PRIVY_APP_ID, PRIVY_APP_SECRET",
} as const satisfies Record<SafeProxyProvider, string>;

it("requires the credential settings of the providers in its release channel, and only theirs", async () => {
  const { releaseChannel, offered } = channelOfferingOne();
  assert.equal(
    await startupFailure("src/local.ts", {
      K_SERVICE: undefined,
      SDP_SAFE_PROXY_PORT: "48792",
      SDP_RELEASE_CHANNEL: releaseChannel,
    }),
    CREDENTIAL_SETTINGS[offered]
  );
});

type MockGoogleSettings = Partial<Settings & { PRIVY_APP_ID: string; PRIVY_APP_SECRET: string }>;

function startWithMockGoogle(settings: MockGoogleSettings) {
  return spawn(process.execPath, ["--import", "tsx", "src/test/helpers/cloud-run-key-fetch.ts"], {
    cwd: APP_DIR,
    env: {
      PATH: process.env.PATH,
      ...SETTINGS,
      SDP_RELEASE_CHANNEL: "stable",
      SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: String(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS + 1),
      PRIVY_APP_ID: "test",
      PRIVY_APP_SECRET: "test",
      ...settings,
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
}

it("on Cloud Run serving only mainnet, starts without any platform provider credentials", {
  timeout: 10_000,
}, async (t) => {
  const child = startWithMockGoogle({
    PORT: "48793",
    SAFE_PROXY_ALLOWED_CLUSTERS: "mainnet-beta",
    SDP_RELEASE_CHANNEL: EVERY_PROVIDER_CHANNEL,
    PRIVY_APP_ID: undefined,
    PRIVY_APP_SECRET: undefined,
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  const messages = on(child, "message", { signal: t.signal, close: ["exit"] });
  assert.equal((await messages.next()).value?.[0], 0);
});

it("stays live but refuses traffic through a 150s Google key outage, then verifies callers", {
  timeout: 10_000,
}, async (t) => {
  const child = startWithMockGoogle({});
  t.after(() => {
    child.kill();
  });
  const messages = on(child, "message", { signal: t.signal, close: ["exit"] });
  const get = (path: string, token?: string) =>
    fetch(`http://127.0.0.1:${SETTINGS.PORT}${path}`, {
      signal: t.signal,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  const wallets = "/privy/devnet/v1/wallets";
  const credentials = "/credentials/test/versions";
  const assertPending = async () => {
    assert.equal((await get("/health")).status, 200);
    for (const path of ["/health/ready", wallets, credentials]) {
      const response = await get(path);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "sdp_safe_proxy_caller_check_unavailable" });
    }
  };

  assert.equal((await messages.next()).value?.[0], 0);
  await assertPending();
  for (const time of [
    2_000, 6_000, 14_000, 30_000, 46_000, 62_000, 78_000, 94_000, 110_000, 126_000, 142_000,
    158_000,
  ]) {
    child.send("fail");
    assert.equal((await messages.next()).value?.[0], time);
  }
  await assertPending();

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  child.send({ keys: [await exportJWK(publicKey)] });
  assert.equal((await messages.next()).value?.[0], "ready");
  const ready = await get("/health/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), {
    status: "ok",
    revision: SETTINGS.K_REVISION,
    commit: SETTINGS.SDP_BUILD_SHA,
  });
  assert.equal((await get(wallets)).status, 401);
  assert.equal((await get(credentials)).status, 401);

  // A valid caller reaches the endpoint allowlist without contacting a provider.
  const token = await new SignJWT({ email: API_CALLER, email_verified: true })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer("https://accounts.google.com")
    .setAudience(SETTINGS.SAFE_PROXY_AUDIENCE)
    .setIssuedAt(158)
    .setExpirationTime(3758)
    .sign(privateKey);
  const outside = await get("/privy/mainnet-beta/v1/wallets", token);
  assert.equal(outside.status, 403);
  assert.deepEqual(await outside.json(), { error: "sdp_safe_proxy_cluster_not_allowed" });
  const response = await get("/privy/devnet/v1/undeclared", token);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "sdp_safe_proxy_endpoint_not_allowed" });
});

it("shuts down cleanly during the key retry delay", { timeout: 10_000 }, async (t) => {
  const child = startWithMockGoogle({});
  t.after(() => {
    child.kill("SIGKILL");
  });
  const messages = on(child, "message", { signal: t.signal, close: ["exit"] });
  assert.equal((await messages.next()).value?.[0], 0);
  child.send("pause");
  assert.equal((await messages.next()).value?.[0], "sleeping");
  const closed = once(child, "close", { signal: t.signal });
  child.kill("SIGTERM");
  assert.deepEqual(await closed, [0, null]);
});

it("the deployed entry does not start off Cloud Run, and the local entry does not start on it", async () => {
  assert.deepEqual(
    [
      await startupFailure("src/server.ts", { K_SERVICE: undefined }),
      await startupFailure("src/local.ts", { SDP_SAFE_PROXY_PORT: "48792" }),
    ],
    [
      "invalid settings: K_SERVICE",
      "invalid settings: K_SERVICE (the local entry does not run on Cloud Run)",
    ]
  );
});
