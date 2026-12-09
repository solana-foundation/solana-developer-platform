import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { translateEnglish as t } from "@/test/i18n";
import { ApiKeyExpiryText } from "./api-key-expiry-text";
import { apiKeyExpiry } from "./api-key-presentation";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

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
