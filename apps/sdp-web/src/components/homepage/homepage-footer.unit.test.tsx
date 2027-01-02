// @vitest-environment jsdom
import { SDP_GITHUB_REPO_URL, SDP_TERMS_PATH } from "@sdp/types/site";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import type { HomepageLinks, SitePage } from "./homepage-links";

vi.mock("@/i18n/server", async () => {
  const { getMessages } = await import("@/i18n/messages");
  const { translate } = await import("@/i18n/translate");
  return {
    getTranslations: async () => (key: MessageKey, values?: TranslationValues) =>
      translate(getMessages("en"), key, values),
  };
});

import { HomepageFooter } from "./homepage-footer";

const links: HomepageLinks = {
  signup: { kind: "signup", href: "/sign-up", label: "Create account", external: false },
  sandbox: { kind: "signup", href: "/sign-up", label: "Create account", external: false },
  signIn: "/sign-in",
  docs: "https://docs.example/docs",
  openapi: "https://docs.example/docs/reference/api",
  llms: "https://docs.example/docs/ai/llms.txt",
};

async function renderFooter(page: SitePage = "home") {
  const html = renderToStaticMarkup(await HomepageFooter({ page, links }));
  return new DOMParser().parseFromString(html, "text/html");
}

function listedLinks(doc: Document) {
  return Object.fromEntries(
    Array.from(doc.querySelectorAll("li a")).map((a) => [a.textContent, a.getAttribute("href")])
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("HomepageFooter", () => {
  it("is the page's footer on the night ground", async () => {
    const doc = await renderFooter();
    const footer = doc.querySelector("footer#footer");
    expect(footer?.getAttribute("data-ground")).toBe("night");
  });

  it("names its three columns with h2 headings, after the close's h2", async () => {
    const doc = await renderFooter();
    const headings = Array.from(doc.querySelectorAll("h1, h2, h3, h4"));
    expect(headings.map((h) => h.tagName)).toEqual(["H2", "H2", "H2"]);
    expect(headings.map((h) => h.textContent)).toEqual(["Platform", "Developers", "Ecosystem"]);
  });

  it("links home through the wordmark, named for screen readers", async () => {
    const doc = await renderFooter();
    const brand = doc.querySelector('a[href="/"]');
    expect(brand?.getAttribute("aria-label")).toBe("Solana Developer Platform home");
    expect(brand?.querySelector("img")?.getAttribute("alt")).toBe("");
  });

  it("points every link at a real target", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    expect(listedLinks(await renderFooter())).toEqual({
      Issuance: "#issuance",
      Payments: "#payments",
      Markets: "#markets",
      Interfaces: "#interfaces",
      Docs: links.docs,
      OpenAPI: links.openapi,
      GitHub: SDP_GITHUB_REPO_URL,
      Partners: "#stack",
      Builders: "#builders",
    });
  });

  it("links the Earn page in place of Markets where the deployment serves it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    const listed = listedLinks(await renderFooter());
    expect(listed["Solana Earn"]).toBe("/earn");
    expect(listed).not.toHaveProperty("Markets");
  });

  it("leads back to the homepage's sections from the Earn page", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    expect(listedLinks(await renderFooter("earn"))).toMatchObject({
      Issuance: "/#issuance",
      Payments: "/#payments",
      Interfaces: "/#interfaces",
      Partners: "/#stack",
      Builders: "/#builders",
    });
  });

  it("names who provides the platform", async () => {
    const doc = await renderFooter();
    expect(doc.body.textContent).toContain("Provided by the Solana Foundation");
  });

  it("links the Terms of Use from its last line", async () => {
    const doc = await renderFooter();
    const terms = doc.querySelector(`a[href="${SDP_TERMS_PATH}"]`);
    expect(terms?.textContent).toBe("Terms of Use");
  });
});
