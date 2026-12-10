import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { translateEnglish as t } from "@/test/i18n";
import { ApiKeyExpiryText } from "./api-key-expiry-text";
import { apiKeyExpiry } from "./api-key-presentation";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("ApiKeyExpiryText", () => {
  it("shows the key expired at its exact expiry instant", () => {
    const markup = renderToStaticMarkup(
      <ApiKeyExpiryText
        expiry={apiKeyExpiry("2026-12-09T12:00:00.000Z", NOW)}
        locale="en"
        timeZone="UTC"
        t={t}
      />
    );

    expect(markup).toContain("Expired Dec 9, 2026");
  });
});
