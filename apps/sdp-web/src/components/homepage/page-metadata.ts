import type { Metadata, ResolvingMetadata } from "next";
import { getTranslations } from "@/i18n/server";

/**
 * A public page's own title and description; the rest of the site keeps the layout's. A page that
 * sets `openGraph` or `twitter` replaces the layout's whole object, so the layout's fields come
 * along, and so do the share images it resolved from the file conventions (`opengraph-image.tsx`,
 * `twitter-image.tsx`), which belong to the layout's segment, not the page's.
 *
 * @param parent - The layout's metadata, as Next.js hands it to `generateMetadata`.
 * @param page.title - The page's title, when it is not the site's name.
 * @param page.description - What the page is about.
 * @returns The page's metadata.
 */
export async function publicPageMetadata(
  parent: ResolvingMetadata,
  { title, description }: { title?: string; description: string }
): Promise<Metadata> {
  const [t, inherited] = await Promise.all([getTranslations(), parent]);
  const siteName = t("Metadata.title");
  const card = { title: title ?? siteName, description };
  return {
    title: title ?? { absolute: siteName },
    description,
    openGraph: { type: "website", siteName, ...card, images: inherited.openGraph?.images },
    twitter: { card: "summary_large_image", ...card, images: inherited.twitter?.images },
  };
}
