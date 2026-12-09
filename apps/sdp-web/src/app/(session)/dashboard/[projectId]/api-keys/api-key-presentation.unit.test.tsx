import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { translateEnglish as t } from "@/test/i18n";
import { ApiKeyExpiryText, apiKeyExpiry, formatLastUsed } from "./api-key-presentation";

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
      "at exactly now",
      "2026-12-09T12:00:00.000Z",
      { kind: "soon", at: "2026-12-09T12:00:00.000Z", remainingMs: 0 },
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

describe("ApiKeyExpiryText", () => {
  it("reads a key at its exact expiry instant as in its last hour", () => {
    const markup = renderToStaticMarkup(
      <ApiKeyExpiryText
        expiry={apiKeyExpiry("2026-12-09T12:00:00.000Z", NOW)}
        locale="en"
        timeZone="UTC"
        t={t}
      />
    );

    expect(markup).toContain("Expires in 1 h");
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
