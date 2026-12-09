import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { fireblocksErrorCode, fireblocksIdempotencyKey } from "./http";

describe("fireblocksIdempotencyKey", () => {
  it.each([
    [
      "hashes a key longer than 40 characters whole to 40",
      "sdp-proposal-6f1c2a9e-4b7d-4e2a-9c1d-8f3b5a7e2d10",
      "a10c76b5880dd29931e729afa7d2d271232e2908",
    ],
    [
      "keeps a 40-character key as it is",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
      "xfr_9246a4cf-86f4-415b-b91c-1d9f4d11eed8",
    ],
  ])("%s", async (_case, key, sent) => {
    assert.equal(await fireblocksIdempotencyKey(key), sent);
  });
});

describe("fireblocksErrorCode", () => {
  it.each([
    ["a numeric code", { code: 9003, message: "sensitive provider text" }, 9003],
    ["a numeric string", { code: "9003" }, 9003],
    ["a code that is text", { code: "sensitive provider text" }, undefined],
    ["no body", null, undefined],
  ])("reads the code from an answer with %s, never its text", (_case, body, code) => {
    assert.equal(fireblocksErrorCode({ status: 400, body }), code);
  });
});
