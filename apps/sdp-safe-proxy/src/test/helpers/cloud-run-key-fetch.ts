import assert from "node:assert/strict";
import { once } from "node:events";
import { mock } from "node:test";
import { z } from "zod";
import { fakeSecretManager } from "./secret-manager";

assert.ok(process.send);
const send = process.send.bind(process);
const settings = z
  .object({
    GCP_SECRET_MANAGER_PROJECT_ID: z.string(),
    GCP_SECRET_MANAGER_SECRET_PREFIX: z.string(),
    SAFE_PROXY_PLATFORM_PRIVY_SECRET_VERSION: z.string(),
  })
  .parse(process.env);
const google = fakeSecretManager({
  projectId: settings.GCP_SECRET_MANAGER_PROJECT_ID,
  secretPrefix: settings.GCP_SECRET_MANAGER_SECRET_PREFIX,
});
const pinned = /^projects\/[^/]+\/secrets\/([^/]+)\/versions\/1$/.exec(
  settings.SAFE_PROXY_PLATFORM_PRIVY_SECRET_VERSION
);
assert.ok(pinned, "the platform Privy key is pinned at version 1");
google.holdSecret(pinned[1], [
  { state: "ENABLED", payload: JSON.stringify({ appId: "app_k4w", appSecret: "secret-k4w" }) },
]);

mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
  if (
    url.startsWith("http://metadata.google.internal/computeMetadata/v1/") ||
    url.startsWith("https://secretmanager.googleapis.com/v1/")
  ) {
    return google.fetch(url, init);
  }
  if (url === "https://api.privy.io/v1/wallets?limit=1") return Response.json({ data: [] });
  assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
  send(Date.now());
  const [answer] = await once(process, "message");
  if (answer === "fail" || answer === "pause") {
    // Let the server schedule its backoff before advancing the test clock.
    setImmediate(() => {
      if (answer === "pause") send("sleeping");
      else mock.timers.runAll();
    });
    throw new TypeError("simulated Google key fetch failure");
  }
  return Response.json(answer);
});

await import("@/server");
send("ready");
