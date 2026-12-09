import assert from "node:assert/strict";
import { once } from "node:events";
import { mock } from "node:test";
import { z } from "zod";
import { fakeSecretManager } from "./secret-manager";

const failures = Number(process.argv[2]);
assert.ok(Number.isInteger(failures));
assert.ok(process.send);
const send = process.send.bind(process);
const settings = z
  .object({
    GCP_SECRET_MANAGER_PROJECT_ID: z.string(),
    GCP_SECRET_MANAGER_SECRET_PREFIX: z.string(),
  })
  .parse(process.env);
const google = fakeSecretManager({
  projectId: settings.GCP_SECRET_MANAGER_PROJECT_ID,
  secretPrefix: settings.GCP_SECRET_MANAGER_SECRET_PREFIX,
});

mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
let attempts = 0;
mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
  if (url.startsWith("http://metadata.google.internal/computeMetadata/v1/project/")) {
    return google.fetch(url, init);
  }
  assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
  attempts += 1;
  send(Date.now());
  if (attempts <= failures) {
    // Let the server schedule its backoff before advancing the test clock.
    setImmediate(() => mock.timers.runAll());
    throw new TypeError("simulated Google key fetch failure");
  }
  const [keys] = await once(process, "message");
  return Response.json(keys);
});

await import("@/server");
send("started");
