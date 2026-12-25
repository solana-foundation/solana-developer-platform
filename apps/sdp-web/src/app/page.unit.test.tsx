import { describe, expect, it, vi } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";

vi.mock("@/i18n/server", async () => {
  const { getMessages } = await import("@/i18n/messages");
  const { translate } = await import("@/i18n/translate");
  return {
    getRequestLocale: async () => "en",
    getTranslations: async () => (key: MessageKey, values?: TranslationValues) =>
      translate(getMessages("en"), key, values),
  };
});

import catalog from "@/messages/en/homepage.json";
import site from "@/messages/en.json";
import { LAYOUT_SHARE_IMAGES, layoutMetadata } from "@/test/layout-metadata";
import { generateMetadata } from "./page";

const props = { searchParams: Promise.resolve({}) };

describe("homepage metadata", () => {
  it("describes the homepage on its own, in the page, the card and the share", async () => {
    const metadata = await generateMetadata(props, layoutMetadata());
    const description = catalog.Homepage.metadata.description;
    expect(metadata.description).toBe(description);
    expect(metadata.openGraph?.description).toBe(description);
    expect(metadata.twitter?.description).toBe(description);
    expect(metadata.description).not.toBe(site.Metadata.description);
  });

  it("keeps the layout's share images, title and card", async () => {
    const metadata = await generateMetadata(props, layoutMetadata());
    expect(metadata.openGraph?.images).toBe(LAYOUT_SHARE_IMAGES.openGraph);
    expect(metadata.twitter?.images).toBe(LAYOUT_SHARE_IMAGES.twitter);
    expect(metadata.title).toEqual({ absolute: site.Metadata.title });
    expect(metadata.openGraph?.title).toBe(site.Metadata.title);
    expect(metadata.twitter).toMatchObject({ card: "summary_large_image" });
  });
});
