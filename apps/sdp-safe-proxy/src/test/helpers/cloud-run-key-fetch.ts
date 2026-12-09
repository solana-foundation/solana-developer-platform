import assert from "node:assert/strict";
import { once } from "node:events";
import { mock } from "node:test";

const failures = Number(process.argv[2]);
assert.ok(Number.isInteger(failures));
assert.ok(process.send);
const send = process.send.bind(process);

mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
let attempts = 0;
mock.method(globalThis, "fetch", async (url: string) => {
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
