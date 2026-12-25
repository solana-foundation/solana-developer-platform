// @vitest-environment jsdom
import { existsSync } from "node:fs";
import path from "node:path";
import { isEarnProviderOnShelf } from "@sdp/types/earn-shelf";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_CARD_ID } from "@/components/earn-landing/contact/contact-context";
import * as contactProvider from "@/components/earn-landing/contact/contact-provider";
import * as contactRequest from "@/components/earn-landing/contact/contact-request";
import { waitlistHref } from "@/components/homepage/homepage-links";
import * as releaseGate from "@/components/homepage/release-gate";
import * as flags from "@/flags";
import type { AppLocale } from "@/i18n/config";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as i18nServer from "@/i18n/server";
import { translateEnglish } from "@/test/i18n";
import { LAYOUT_SHARE_IMAGES, layoutMetadata } from "@/test/layout-metadata";
import EarnPage, { generateMetadata } from "./page";

vi.mock("@clerk/nextjs/server", () => ({ auth: async () => ({ userId: null }) }));
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/flags", () => ({
  betaLabel: async () => false,
  homepageOpenSignup: async () => true,
  sandboxOnBeta: async () => false,
}));

const props = { searchParams: Promise.resolve({}) };

/** The page in English words, its lists and its numbers in `locale`. */
async function renderPage(locale: AppLocale = "en"): Promise<Document> {
  vi.spyOn(i18nServer, "getRequestLocale").mockResolvedValue(locale);
  const { prelude } = await prerender(
    <I18nProvider locale={locale} messages={getMessages("en")}>
      {await EarnPage()}
    </I18nProvider>
  );
  return new DOMParser().parseFromString(await new Response(prelude).text(), "text/html");
}

beforeEach(() => {
  vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
  vi.spyOn(i18nServer, "getTranslations").mockResolvedValue(translateEnglish);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("EarnPage", () => {
  it("does not exist on a deployment that does not run Earn, nor does its title", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    await expect(EarnPage()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(generateMetadata(props, layoutMetadata())).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("reads as one h1 and a h2 for each section", async () => {
    const doc = await renderPage();
    const headings = Array.from(doc.querySelectorAll("main h1, main h2"));
    expect(headings.map((heading) => heading.tagName)).toEqual(["H1", ...Array(6).fill("H2")]);
    expect(headings.slice(1).map((h2) => h2.querySelector(".sr-only")?.textContent)).toEqual([
      translateEnglish("EarnLanding.why.title"),
      translateEnglish("EarnLanding.useCases.title"),
      translateEnglish("EarnLanding.benefits.title"),
      translateEnglish("EarnLanding.sources.title"),
      translateEnglish("EarnLanding.integration.title"),
      "Put idle balances to work on Solana",
    ]);
  });

  it("has a target for every link into itself", async () => {
    const doc = await renderPage();
    const anchors = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href^="#"]'));
    expect(anchors.length).toBeGreaterThan(0);
    for (const { hash } of anchors) expect(doc.querySelector(hash), hash).not.toBeNull();
  });

  it("names no provider that is off the Earn shelf", async () => {
    const markup = (await renderPage()).documentElement.outerHTML;
    const named = EARN_PROVIDERS.filter((id) => {
      const [brand] = id.split("_");
      return new RegExp(`\\b${brand}\\b`, "i").test(markup);
    });
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((id) => !isEarnProviderOnShelf(id))).toEqual([]);
  });

  it.each([
    { reachable: false, cards: 0, links: 0 },
    { reachable: true, cards: 1, links: 2 },
  ])("offers a way to the team only if requests reach them ($reachable)", async (contact) => {
    vi.spyOn(contactRequest, "takesContactRequests").mockReturnValue(contact.reachable);
    const provider = vi.spyOn(contactProvider, "ContactProvider");
    const doc = await renderPage();
    expect(doc.querySelectorAll(`#${CONTACT_CARD_ID}`)).toHaveLength(contact.cards);
    expect(doc.querySelectorAll(`a[href="#${CONTACT_CARD_ID}"]`)).toHaveLength(contact.links);
    expect(provider.mock.calls.length > 0).toBe(contact.reachable);
  });

  it("does not call the waitlist a sandbox, in any of its links", async () => {
    vi.spyOn(flags, "homepageOpenSignup").mockResolvedValue(false);
    const doc = await renderPage();
    const links = Array.from(doc.querySelectorAll(`main a[href="${waitlistHref}"]`));
    expect(links.length).toBeGreaterThan(0);
    expect(new Set(links.map((link) => link.textContent))).toEqual(
      new Set([translateEnglish("Homepage.cta.joinWaitlist")])
    );
  });

  it("writes its lists and its amounts as the reader's language does", async () => {
    const doc = await renderPage("es");
    const why = doc.querySelector("#why")?.textContent;
    expect(doc.querySelector("#earn ul")?.textContent).toContain("USDC, USDT, USDG, PYUSD y OUSD");
    expect(why).toContain("USDC, USDT, USDG, PYUSD y OUSD");
    expect(why).toContain("Kamino, Jupiter, Veda y Hastra");
    /* Spanish puts the dollar sign last: one before an amount was written by hand */
    for (const section of ["#earn", "#use-cases", "#benefits", "#sources"]) {
      expect(doc.querySelector(section)?.innerHTML, section).toMatch(/\d&nbsp;\$</);
      expect(doc.querySelector(section)?.innerHTML, section).not.toMatch(/\$[1-9]/);
    }
  });

  it("ships every picture it shows", async () => {
    const markup = (await renderPage()).documentElement.outerHTML;
    const pictures = new Set(markup.match(/\/[\w/-]+\.(?:png|svg)/g));
    expect(pictures.size).toBeGreaterThan(0);
    for (const picture of pictures) {
      expect(existsSync(path.join(process.cwd(), "public", picture)), picture).toBe(true);
    }
  });
});

describe("Earn page metadata", () => {
  it("has its own title and description, in the page, the card and the share", async () => {
    const metadata = await generateMetadata(props, layoutMetadata());
    const words = {
      title: translateEnglish("EarnLanding.metadata.title"),
      description: translateEnglish("EarnLanding.metadata.description"),
    };
    expect(metadata).toMatchObject({
      ...words,
      openGraph: { ...words, images: LAYOUT_SHARE_IMAGES.openGraph },
      twitter: { ...words, images: LAYOUT_SHARE_IMAGES.twitter },
    });
  });

  it.each([
    { published: false, canonical: undefined },
    { published: true, canonical: "https://platform.solana.com/earn" },
  ])(
    "names production's page as the one to list only if it is there ($published)",
    async (page) => {
      vi.stubEnv("NEXT_PUBLIC_SDP_WEB_URL", "https://platform-devnet.solana.com");
      vi.spyOn(releaseGate, "productionServesEarnPage").mockReturnValue(page.published);
      const { alternates } = await generateMetadata(props, layoutMetadata());
      expect(alternates?.canonical).toBe(page.canonical);
    }
  );
});
