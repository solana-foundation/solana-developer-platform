import { describe, expect, it } from "vitest";
import { testApiKey, testApiKeyWallet } from "@/test/api-keys";
import { translateEnglish } from "@/test/i18n";
import { apiKeyExpiry, apiKeyWalletScopeSummary, formatLastUsed } from "./api-key-presentation";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("apiKeyExpiry", () => {
  it.each([
    ["no expiry", null, { kind: "none" }],
    ["unreadable expiry", "2026-02-31T12:00:00.000Z", { kind: "expired", at: null }],
    ["legacy UTC expiry", "2026-12-09 12:00:00", { kind: "expired", at: "2026-12-09 12:00:00" }],
    [
      "a millisecond past now",
      "2026-12-09T11:59:59.999Z",
      { kind: "expired", at: "2026-12-09T11:59:59.999Z" },
    ],
    [
      "at exactly now",
      "2026-12-09T12:00:00.000Z",
      { kind: "expired", at: "2026-12-09T12:00:00.000Z" },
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

describe("formatLastUsed", () => {
  it.each([
    ["23 h 35 min ago by its hours, not as yesterday", "2026-12-08T12:25:00.000Z", "23h ago"],
    ["stamped ahead of this clock as just now", "2026-12-09T12:02:00.000Z", "this minute"],
  ])("reads a use %s", (_case, lastUsedAt, label) => {
    expect(formatLastUsed(lastUsedAt, NOW, "en", "UTC")).toEqual({ kind: "at", label });
  });
});

describe("apiKeyWalletScopeSummary", () => {
  it("labels a selected key with no wallets No wallets, naming none", () => {
    const treasury = testApiKeyWallet("wallet_treasury", "Treasury", 1);
    const key = testApiKey({ walletScope: "selected", walletIds: [] });
    expect(
      apiKeyWalletScopeSummary(key, new Map([[treasury.id, treasury]]), translateEnglish)
    ).toEqual({ label: "No wallets", names: null });
  });
});
