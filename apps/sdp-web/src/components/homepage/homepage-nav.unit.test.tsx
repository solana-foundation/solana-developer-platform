// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";

vi.mock("@/i18n/server", async () => {
  const { getMessages } = await import("@/i18n/messages");
  const { translate } = await import("@/i18n/translate");
  return {
    getTranslations: async () => (key: MessageKey, values?: TranslationValues) =>
      translate(getMessages("en"), key, values),
  };
});
vi.mock("next/navigation", () => import("@/test/next-navigation"));

import { getMessages } from "@/i18n/messages";
import { translate } from "@/i18n/translate";
import { EnglishI18n } from "@/test/i18n";
import type { HomepageLinks, SitePage } from "./homepage-links";
import { HomepageNav } from "./homepage-nav";
import { pickGround } from "./nav/use-nav-scroll";

const waitlistLinks: HomepageLinks = {
  signup: {
    kind: "waitlist",
    href: "https://example.com/waitlist",
    label: "Join the waitlist",
    external: true,
  },
  sandbox: {
    kind: "waitlist",
    href: "https://example.com/waitlist",
    label: "Join the waitlist",
    external: true,
  },
  signIn: "/sign-in",
  docs: "https://docs.example/docs",
  openapi: "https://docs.example/docs/reference/api",
  llms: "https://docs.example/docs/ai/llms.txt",
};

const t = (key: MessageKey, values?: TranslationValues) =>
  translate(getMessages("en"), key, values);

const openLinks: HomepageLinks = {
  ...waitlistLinks,
  signup: { kind: "signup", href: "/sign-up", label: "Create account", external: false },
  sandbox: { kind: "signup", href: "/sign-up", label: "Create account", external: false },
};

async function renderNav(links: HomepageLinks, page: SitePage = "home") {
  return render(await HomepageNav({ page, links }), { wrapper: EnglishI18n });
}

function hrefsIn(container: HTMLElement, id: string) {
  return Array.from(container.querySelectorAll(`#${id} a`)).map((a) => a.getAttribute("href"));
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  document.documentElement.style.overflow = "";
});

describe("HomepageNav", () => {
  it("renders the landmarks, the skip link and the account links", async () => {
    await renderNav(openLinks);

    expect(screen.getByRole("link", { name: t("Homepage.nav.skip") })).toHaveProperty(
      "hash",
      "#main"
    );
    expect(screen.getByRole("banner")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: t("Homepage.nav.primary") })).toBeTruthy();
    expect(screen.getByRole("link", { name: t("Homepage.nav.home") }).getAttribute("href")).toBe(
      "/"
    );

    const banner = screen.getByRole("banner");
    expect(
      within(banner).getByRole("button", { name: t("Shared.dashboardShell.language") })
    ).toBeTruthy();
    expect(
      within(banner)
        .getByRole("link", { name: t("Homepage.cta.signIn") })
        .getAttribute("href")
    ).toBe("/sign-in");
    const signup = within(banner).getByRole("link", { name: "Create account" });
    expect(signup.getAttribute("href")).toBe("/sign-up");
    expect(signup.getAttribute("target")).toBeNull();
  });

  it("opens the waitlist in a new tab from the account action and the platform panel while signup is closed", async () => {
    await renderNav(waitlistLinks);

    const banner = screen.getByRole("banner");
    const platform = within(banner).getByRole("region", { name: t("Homepage.nav.platform.label") });
    const waitlist = within(banner).getAllByRole("link", { name: "Join the waitlist" });
    expect(waitlist).toHaveLength(2);
    expect(waitlist.filter((link) => platform.contains(link))).toHaveLength(1);
    for (const signup of waitlist) {
      expect(signup.getAttribute("href")).toBe("https://example.com/waitlist");
      expect(signup.getAttribute("target")).toBe("_blank");
      expect(signup.getAttribute("rel")).toBe("noreferrer");
    }
  });

  it("shows only the dashboard link to a signed-in visitor", async () => {
    await renderNav({
      ...openLinks,
      signup: { kind: "dashboard", href: "/dashboard", label: "Dashboard", external: false },
      sandbox: { kind: "dashboard", href: "/dashboard", label: "Dashboard", external: false },
      signIn: "/dashboard",
      signedIn: true,
    });

    const banner = screen.getByRole("banner");
    expect(within(banner).queryByRole("link", { name: t("Homepage.cta.signIn") })).toBeNull();
    expect(within(banner).queryByRole("link", { name: "Create account" })).toBeNull();
    // the account action and the docs panel's Dashboard link
    const dashboards = within(banner).getAllByRole("link", { name: "Dashboard" });
    expect(dashboards).toHaveLength(2);
    for (const link of dashboards) {
      expect(link.getAttribute("href")).toBe("/dashboard");
      expect(link.getAttribute("target")).toBeNull();
    }
  });

  it("points the panels at the in-page sections and the docs", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    const { container } = await renderNav(openLinks);

    expect(hrefsIn(container, "homepage-nav-platform")).toEqual([
      "#issuance",
      "#payments",
      "#markets",
      "#stack",
      "#interfaces",
      "#network",
      "/sign-up",
    ]);
    expect(screen.getByRole("link", { name: t("Homepage.nav.platform.sandbox") })).toBeTruthy();
    const docs = hrefsIn(container, "homepage-nav-docs");
    expect(docs.slice(0, 3)).toEqual([openLinks.docs, openLinks.openapi, openLinks.llms]);
    expect(docs).toContain("/sign-in");
  });

  it("links the Earn page in place of Markets where the deployment serves it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    const { container } = await renderNav(openLinks);

    const platform = hrefsIn(container, "homepage-nav-platform");
    expect(platform).toContain("/earn");
    expect(platform).not.toContain("#markets");
    expect(container.querySelector("[aria-current]")).toBeNull();
  });

  it("names the Earn page as the current one, and leads back to the homepage's sections", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    const { container } = await renderNav(openLinks, "earn");

    expect(hrefsIn(container, "homepage-nav-platform")).toEqual([
      "/#issuance",
      "/#payments",
      "/earn",
      "/#stack",
      "/#interfaces",
      "/#network",
      "/sign-up",
    ]);
    // once in the panel, once in the phone menu
    const current = Array.from(container.querySelectorAll('[aria-current="page"]'));
    expect(current.map((link) => link.getAttribute("href"))).toEqual(["/earn", "/earn"]);
  });

  it("leaves Builders out of the bar; the footer keeps it", async () => {
    const { container } = await renderNav(openLinks);
    expect(container.querySelector("#homepage-nav-builders")).toBeNull();
    expect(screen.queryByRole("button", { name: "Builders" })).toBeNull();
    expect(container.querySelector('a[href="#builders"]')).toBeNull();
  });

  it("opens a panel from its trigger, not from focus, and returns focus to it on Escape", async () => {
    await renderNav(openLinks);
    const trigger = screen.getByRole("button", { name: t("Homepage.nav.docs.label") });
    expect(trigger.getAttribute("aria-controls")).toBe("homepage-nav-docs");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Tab reaching the trigger leaves the panel shut, so the next Tab moves on through the bar.
    act(() => trigger.focus());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const panelLink = screen.getByRole("link", { name: t("Homepage.nav.docs.dashboard") });
    act(() => panelLink.focus());
    fireEvent.keyDown(panelLink, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("closes the open panel when focus moves on to the next trigger", async () => {
    await renderNav(openLinks);
    const platform = screen.getByRole("button", { name: t("Homepage.nav.platform.label") });
    const docs = screen.getByRole("button", { name: t("Homepage.nav.docs.label") });

    act(() => platform.focus());
    fireEvent.click(platform);
    expect(platform.getAttribute("aria-expanded")).toBe("true");

    act(() => docs.focus());
    expect(platform.getAttribute("aria-expanded")).toBe("false");
    expect(docs.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes the open panel when the window narrows past the bar", async () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true,
      media: query,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
        listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
        listeners.delete(listener),
    }));
    try {
      await renderNav(openLinks);
      const trigger = screen.getByRole("button", { name: t("Homepage.nav.docs.label") });
      fireEvent.click(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      act(() => {
        for (const listener of listeners) {
          // SAFETY: the bar's listener reads only `matches` from the event.
          listener({ matches: false } as MediaQueryListEvent);
        }
      });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens the phone menu with focus inside, locks scroll and closes back to the burger", async () => {
    await renderNav(openLinks);
    const burger = screen.getByRole("button", { name: t("Homepage.nav.openMenu") });
    expect(burger.getAttribute("aria-controls")).toBe("homepage-mobile-menu");

    fireEvent.click(burger);
    expect(burger.getAttribute("aria-expanded")).toBe("true");
    expect(burger.getAttribute("aria-label")).toBe(t("Homepage.nav.closeMenu"));
    const menu = screen.getByRole("navigation", { name: t("Homepage.nav.menu") });
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.documentElement.style.overflow).toBe("hidden");

    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    expect(burger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(burger);
    expect(document.documentElement.style.overflow).toBe("");

    fireEvent.click(burger);
    fireEvent.click(within(menu).getByRole("link", { name: t("Homepage.nav.platform.partners") }));
    expect(burger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(burger);
  });
});

describe("pickGround", () => {
  function section(ground: string | null, top: number, bottom: number) {
    const el = document.createElement("section");
    if (ground) el.setAttribute("data-ground", ground);
    // SAFETY: jsdom has no layout; pickGround reads only these box fields from the rect.
    el.getBoundingClientRect = () => ({ top, bottom }) as DOMRect;
    document.body.append(el);
  }

  it("takes the ground of the section under the line", () => {
    section("paper", -500, 100);
    section("night", 100, 900);
    expect(pickGround(null, 500)).toBe("night");
    expect(pickGround(null, 50)).toBe("paper");
  });

  it("takes the later of two sections that overlap, the one on top", () => {
    section("paper", 0, 500);
    section("night", 468, 900);
    expect(pickGround(null, 480)).toBe("night");
  });

  it("counts a section without the mark as paper", () => {
    section(null, 0, 900);
    expect(pickGround(null, 500)).toBe("paper");
  });
});
