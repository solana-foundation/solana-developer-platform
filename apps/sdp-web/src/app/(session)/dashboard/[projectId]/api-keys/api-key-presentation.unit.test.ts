import { describe, expect, it } from "vitest";
import { apiKeyExpiry } from "./api-key-presentation";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("apiKeyExpiry", () => {
  it.each([
    ["no expiry", null, { kind: "none" }],
    [
      "a millisecond past now",
      "2026-12-09T11:59:59.999Z",
      { kind: "expired", at: "2026-12-09T11:59:59.999Z" },
    ],
    [
      "a millisecond ahead",
      "2026-12-09T12:00:00.001Z",
      { kind: "soon", at: "2026-12-09T12:00:00.001Z", remainingMs: 1 },
    ],
    [
      "exactly seven days ahead",
      "2026-12-16T12:00:00.000Z",
      { kind: "soon", at: "2026-12-16T12:00:00.000Z", remainingMs: 604_800_000 },
    ],
    [
      "a millisecond past seven days",
      "2026-12-16T12:00:00.001Z",
      { kind: "later", at: "2026-12-16T12:00:00.001Z" },
    ],
  ])("reads a key expiring %s", (_case, expiresAt, expected) => {
    expect(apiKeyExpiry(expiresAt, NOW)).toEqual(expected);
  });
});
