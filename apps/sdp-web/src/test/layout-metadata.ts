import type { ResolvedMetadata } from "next";
import { createDefaultMetadata } from "next/dist/lib/metadata/default-metadata";
import site from "@/messages/en.json";

/** The share images Next.js resolves from the layout's `opengraph-image` and `twitter-image`. */
export const LAYOUT_SHARE_IMAGES = {
  openGraph: [{ url: "https://platform.solana.com/opengraph-image.png" }],
  twitter: [{ url: "https://platform.solana.com/twitter-image.png" }],
};

/** The root layout's resolved metadata, as a page's `generateMetadata` receives it. */
export function layoutMetadata(): Promise<ResolvedMetadata> {
  const title = { absolute: site.Metadata.title, template: null };
  return Promise.resolve({
    ...createDefaultMetadata(),
    openGraph: { type: "website", title, url: null, images: LAYOUT_SHARE_IMAGES.openGraph },
    twitter: {
      card: "summary_large_image",
      title,
      site: null,
      siteId: null,
      creator: null,
      creatorId: null,
      description: null,
      images: LAYOUT_SHARE_IMAGES.twitter,
    },
  });
}
