import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import { exportJWK, generateKeyPair } from "jose";
import type { SafeProxyProvider } from "@/endpoints/providers";
import { channelOfferingOne, EVERY_PROVIDER_CHANNEL } from "./test/helpers/release-channels";

const APP_DIR = fileURLToPath(new URL("..", import.meta.url));
const API_CALLER = "api-k4w@sdp-test.iam.gserviceaccount.com";
const SETTINGS = {
  K_SERVICE: "sdp-safe-proxy",
  K_REVISION: "sdp-safe-proxy-00042-k4w",
  SDP_BUILD_SHA: "k4w-build",
  PORT: "48791",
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

// Through the local entry: the deployed one loads Google's identity keys before it reads these.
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

function startupWithKeyFailures(failures: number) {
  return spawn(
    process.execPath,
    ["--import", "tsx", "src/test/helpers/cloud-run-key-fetch.ts", String(failures)],
    {
      cwd: APP_DIR,
      env: {
        PATH: process.env.PATH,
        ...SETTINGS,
        SDP_RELEASE_CHANNEL: "stable",
        SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: String(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS + 1),
        PRIVY_APP_ID: "test",
        PRIVY_APP_SECRET: "test",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    }
  );
}

it("retries the Google key fetch and stays unready until the keys load", {
  timeout: 10_000,
}, async (t) => {
  const child = startupWithKeyFailures(1);
  t.after(() => {
    child.kill();
  });
  const messages = on(child, "message", { signal: t.signal, close: ["exit"] });
  assert.equal((await messages.next()).value?.[0], 0);
  assert.equal((await messages.next()).value?.[0], 2_000);

  const readinessUrl = `http://127.0.0.1:${SETTINGS.PORT}/health/ready`;
  await assert.rejects(fetch(readinessUrl, { signal: t.signal }), (error: unknown) => {
    assert.ok(error instanceof TypeError);
    assert.match(String(error.cause), /ECONNREFUSED/);
    return true;
  });

  const { publicKey } = await generateKeyPair("RS256");
  child.send({ keys: [await exportJWK(publicKey)] });
  assert.equal((await messages.next()).value?.[0], "started");
  const ready = await fetch(readinessUrl, { signal: t.signal });
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), {
    status: "ok",
    revision: SETTINGS.K_REVISION,
    commit: SETTINGS.SDP_BUILD_SHA,
  });
});

it("backs off between key fetches and exits after five failures", {
  timeout: 10_000,
}, async (t) => {
  const child = startupWithKeyFailures(5);
  t.after(() => {
    child.kill();
  });
  const fetchTimes: unknown[] = [];
  child.on("message", (message) => fetchTimes.push(message));
  const [code] = await once(child, "close", { signal: t.signal });
  assert.equal(code, 1);
  assert.deepEqual(fetchTimes, [0, 2_000, 6_000, 14_000, 30_000]);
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
