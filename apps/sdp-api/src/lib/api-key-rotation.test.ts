import { describe, expect, it } from "vitest";
import { apiKeyLifecycleStatus, apiKeyRowRefusal } from "./api-key-rotation";

const NOW = Date.parse("2026-10-09T12:00:00.000Z");
const BEFORE_NOW = "2026-10-09T11:00:00.000Z";
const AFTER_NOW = "2026-10-10T00:00:00.000Z";
const LIVE = { status: "active", expires_at: null, rotation_deadline: null } as const;

describe("apiKeyRowRefusal", () => {
  it.each([
    ["an active key", LIVE, null],
    ["a revoked key", { ...LIVE, status: "revoked" }, "revoked"],
    ["a deactivated key", { ...LIVE, status: "deactivated" }, "revoked"],
    ["an expired status", { ...LIVE, status: "expired" }, "expired"],
    ["a past expiry", { ...LIVE, expires_at: "2026-10-09T11:59:59.000Z" }, "expired"],
    [
      "an expiry at the current instant",
      { ...LIVE, expires_at: "2026-10-09T14:00:00+02:00" },
      "expired",
    ],
    ["a malformed rotation deadline", { ...LIVE, rotation_deadline: "" }, "expired"],
    ["a future expiry", { ...LIVE, expires_at: "2026-10-10T00:00:00.000Z" }, null],
    ["a malformed expiry", { ...LIVE, expires_at: "not-a-date" }, "expired"],
    [
      "a passed rotation deadline",
      { ...LIVE, rotation_deadline: "2026-10-09T11:00:00.000Z" },
      "expired",
    ],
  ] as const)("judges %s", (_label, row, refusal) => {
    expect(apiKeyRowRefusal(row, NOW)).toBe(refusal);
  });
});

describe("apiKeyLifecycleStatus", () => {
  it.each([
    ["an active key before its expiry", { ...LIVE, expires_at: AFTER_NOW }, "active"],
    ["an active key past its expiry", { ...LIVE, expires_at: BEFORE_NOW }, "expired"],
    [
      "an active key past its rotation deadline",
      { ...LIVE, rotation_deadline: BEFORE_NOW },
      "expired",
    ],
    [
      "a deactivated key past its expiry",
      { ...LIVE, status: "deactivated", expires_at: BEFORE_NOW },
      "deactivated",
    ],
  ] as const)("reads %s", (_label, row, status) => {
    expect(apiKeyLifecycleStatus(row, NOW)).toBe(status);
  });
});
