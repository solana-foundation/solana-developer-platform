// @vitest-environment jsdom

import * as clerk from "@clerk/nextjs";
import { screen, within } from "@testing-library/react";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DvpCreateLoading from "@/app/(session)/dashboard/[projectId]/markets/dvp/create/loading";
import DvpLoading from "@/app/(session)/dashboard/[projectId]/markets/dvp/loading";
import ProjectNotFound from "@/app/(session)/dashboard/[projectId]/not-found";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import * as quickStart from "@/components/dashboard-quick-start";
import { DashboardShell } from "@/components/dashboard-shell";
import * as languagePicker from "@/components/language-picker";
import * as networkDebugPanel from "@/components/network-debug-panel";
import * as sentryUserContext from "@/components/sentry-user-context";
import * as sidebarUserMenu from "@/components/sidebar-user-menu";
import * as workspaceSwitcher from "@/components/workspace-switcher";
import * as workspace from "@/contexts/dashboard-workspace-context";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import {
  dashboardRouter,
  resetDashboardNavigation,
  setDashboardUrl,
} from "@/test/dashboard-navigation";
import { PRODUCTION_PROJECT, SANDBOX_PROJECT } from "@/test/projects";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

/** A signed-in member of the test's Organization, as Clerk's hook reports one. */
const SIGNED_IN: ReturnType<typeof clerk.useAuth> = {
  isLoaded: true,
  isSignedIn: true,
  userId: "user_page_frame",
  sessionId: "sess_page_frame",
  sessionClaims: {
    __raw: "",
    iss: "https://clerk.page-frame.test",
    sub: "user_page_frame",
    sid: "sess_page_frame",
    nbf: 0,
    exp: 0,
    iat: 0,
  },
  actor: null,
  orgId: "org-page-frame",
  orgRole: "org:admin",
  orgSlug: null,
  has: () => true,
  signOut: async () => undefined,
  getToken: async () => null,
};

const SIGNED_OUT: ReturnType<typeof clerk.useAuth> = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  sessionClaims: null,
  actor: null,
  orgId: null,
  orgRole: null,
  orgSlug: null,
  has: () => false,
  signOut: async () => undefined,
  getToken: async () => null,
};

const CLERK_LOADING: ReturnType<typeof clerk.useAuth> = {
  isLoaded: false,
  isSignedIn: undefined,
  userId: undefined,
  sessionId: undefined,
  sessionClaims: undefined,
  actor: undefined,
  orgId: undefined,
  orgRole: undefined,
  orgSlug: undefined,
  has: () => false,
  signOut: async () => undefined,
  getToken: async () => null,
};

// jsdom lays nothing out, so it has no scrollIntoView; the header tabs scroll the active one in.
Element.prototype.scrollIntoView = () => {};

const PROJECT = `/dashboard/${SANDBOX_PROJECT.id}`;
const FLAGS = dashboardFlagsAt("stable");

/** An admin on the sandbox Project with the sidebar open. */
const WORKSPACE: ReturnType<typeof workspace.useDashboardWorkspace> = {
  initialQuickStartStatus: null,
  dashboardAccess: resolveDashboardAccess("admin"),
  flags: FLAGS,
  dashboardCacheScope: { orgId: "org-page-frame", userId: "user-page-frame" },
  projects: [SANDBOX_PROJECT, PRODUCTION_PROJECT],
  sandboxProject: SANDBOX_PROJECT,
  productionProject: PRODUCTION_PROJECT,
  selectedProjectId: SANDBOX_PROJECT.id,
  sdpEnvironment: "sandbox",
  isSidebarOpen: true,
  issuanceTab: "tokens",
  isProjectSwitching: false,
  selectProject: () => undefined,
  setSidebarOpen: () => undefined,
  switchOrganization: async () => undefined,
  toggleSidebar: () => undefined,
};

let container: HTMLDivElement;
let root: Root;

async function renderAt(url: string, children: ReactNode = <div />) {
  setDashboardUrl(url, {});
  await act(async () =>
    root.render(
      <I18nProvider locale="en" messages={getMessages("en")}>
        <DashboardShell flags={FLAGS}>{children}</DashboardShell>
      </I18nProvider>
    )
  );
}

function frame(): Element | null {
  return container.querySelector("[data-dashboard-page-frame]");
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no matchMedia; the shell closes its phone navigation on a breakpoint change.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(clerk, "useAuth").mockReturnValue(SIGNED_IN);
  vi.spyOn(workspace, "useOptionalDashboardWorkspace").mockReturnValue(undefined);
  vi.spyOn(workspace, "useDashboardWorkspace").mockReturnValue(WORKSPACE);
  // Chrome with its own data reads, none of which the frame depends on.
  vi.spyOn(workspaceSwitcher, "WorkspaceSwitcher").mockReturnValue(<span />);
  vi.spyOn(sidebarUserMenu, "SidebarUserMenu").mockReturnValue(<span />);
  vi.spyOn(quickStart, "DashboardQuickStart").mockReturnValue(<span />);
  vi.spyOn(networkDebugPanel, "NetworkDebugPanel").mockReturnValue(<span />);
  vi.spyOn(sentryUserContext, "SentryUserContext").mockReturnValue(null);
  vi.spyOn(languagePicker, "LanguagePicker").mockReturnValue(<span />);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetDashboardNavigation();
  restoreWindowLocation();
});

describe("dashboard shell page frame", () => {
  it("aligns the New Trade title and back link with the wizard column", async () => {
    await renderAt(`${PROJECT}/markets/dvp/create`, <DvpCreateLoading />);

    const title = screen.getByRole("heading", { name: "New Trade", level: 1 });
    const column = title.closest<HTMLElement>(".max-w-flow");
    expect(column).not.toBeNull();
    expect(
      within(column ?? container).getAllByRole("link", { name: "Delivery vs Payment" })
    ).toHaveLength(2);
    const loader = container.querySelector('[data-loading-layout="dvp-trade-create"]');
    expect(loader?.querySelectorAll(".max-w-flow")).toHaveLength(3);
    expect(loader?.closest("[data-dashboard-page-content]")?.classList.contains("max-w-none")).toBe(
      true
    );
  });

  it("keeps Trades and its route loader in the Markets page column", async () => {
    await renderAt(`${PROJECT}/markets`);
    const marketsColumn = container.querySelector("[data-dashboard-page-content]");
    expect(marketsColumn?.classList.contains("max-w-page")).toBe(true);

    await renderAt(`${PROJECT}/markets/dvp`, <DvpLoading />);
    const skeleton = container.querySelector('[data-loading-layout="dvp-trades"]');
    expect(skeleton?.closest("[data-dashboard-page-content]")?.className).toBe(
      marketsColumn?.className
    );

    await renderAt(`${PROJECT}/markets/dvp`, <div>Trades list</div>);
    const tradesColumn = screen.getByText("Trades list").closest("[data-dashboard-page-content]");
    expect(tradesColumn?.className).toBe(marketsColumn?.className);
  });

  // A header that changes height between two routes would otherwise move the kept frame.
  it("replaces the header and content frame on a route change", async () => {
    await renderAt(`${PROJECT}/payments`);
    const first = frame();
    expect(first).not.toBeNull();

    await renderAt(`${PROJECT}/payments/transactions`);

    expect(frame()).not.toBeNull();
    expect(frame()).not.toBe(first);
  });

  it("keeps the frame when only the query changes", async () => {
    await renderAt(`${PROJECT}/payments`);
    const first = frame();

    await renderAt(`${PROJECT}/payments?tab=playground`);

    expect(frame()).toBe(first);
  });

  it("holds a wallet's mark place until the wallet sets its own", async () => {
    const wallet = `${PROJECT}/wallets/wal_test_1`;
    await renderAt(wallet);
    const topBar = container.querySelector("[data-dashboard-stacked-topbar]");
    expect(
      topBar?.querySelector("h1")?.previousElementSibling?.querySelector(".animate-pulse")
    ).not.toBeNull();

    await renderAt(
      wallet,
      <DashboardPageTitle title="Treasury" mark={<span data-real-mark="" />} />
    );

    const named = container.querySelector("[data-dashboard-stacked-topbar]");
    expect(named?.querySelector("h1")?.textContent).toBe("Treasury");
    expect(named?.querySelector("[data-real-mark]")).not.toBeNull();
    expect(named?.querySelector(".animate-pulse")).toBeNull();
  });

  it.each([
    [
      "locks",
      <DashboardPageTitle key="locked" title="New Privy connection" navigationLocked />,
      1,
      "button",
    ],
    ["leaves open", <DashboardPageTitle key="open" title="New Privy connection" />, 0, "link"],
  ] as const)(
    "%s the sidebar and the way back as the page asks",
    async (_label, title, inertAsides, backRole) => {
      await renderAt(`${PROJECT}/integrations/privy/connections/new`, title);

      expect(container.querySelectorAll("aside[inert]")).toHaveLength(inertAsides);
      const locked = backRole === "button";
      const backs = screen.getAllByRole(backRole, { name: "Privy" });
      expect(backs.map((back) => back.hasAttribute("disabled"))).toEqual([locked, locked]);
    }
  );

  // A phone browser's vh is its height with the toolbars hidden, so a vh shell kept a locked
  // page's footer under the toolbar.
  it("sizes a locked page to the visible viewport", async () => {
    await renderAt(`${PROJECT}/wallets/setup`);

    const shell = container.querySelector("main[data-sdp-dashboard-shell]");
    expect(shell?.hasAttribute("data-sdp-locked-viewport")).toBe(true);
    expect(shell?.classList.contains("h-dvh")).toBe(true);
    expect(
      container.querySelector(
        '[class~="h-screen"], [class~="min-h-screen"], [class~="md:h-screen"]'
      )
    ).toBeNull();
  });

  it.each([
    // New draft hides its title, since the flow names itself in its step header.
    ["a route that hides its title", `${PROJECT}/issuance/create`],
    ["an address no route matches", `${PROJECT}/no-such-page`],
  ])("shows a missing page's title on %s", async (_label, url) => {
    await renderAt(url, <ProjectNotFound />);

    const titles = [...container.querySelectorAll("h1")];
    expect(titles.map((title) => title.textContent)).toEqual(["Page not found"]);
    expect(titles[0]?.className).not.toContain("sr-only");
  });

  it("opens the phone's navigation from the header", async () => {
    await renderAt(`${PROJECT}/api-keys`);
    expect(screen.queryByRole("button", { name: "Close navigation overlay" })).toBeNull();

    await act(async () => screen.getByRole("button", { name: "Open navigation" }).click());

    expect(screen.getByRole("button", { name: "Close navigation overlay" })).toBeTruthy();
  });

  it.each([
    ["signed out", SIGNED_OUT],
    ["while Clerk loads", CLERK_LOADING],
  ])("holds the loading screen %s without navigating", async (_label, auth) => {
    vi.spyOn(clerk, "useAuth").mockReturnValue(auth);
    setWindowPathname(`${PROJECT}/payments?tab=x`);

    await renderAt(`${PROJECT}/payments?tab=x`);

    expect(container.querySelector("main[data-shell-loading-skeleton]")).not.toBeNull();
    expect(dashboardRouter.replace).not.toHaveBeenCalled();
    expect(dashboardRouter.push).not.toHaveBeenCalled();
  });
});

describe("dashboard sidebar current row", () => {
  const TRANSACTIONS = `${PROJECT}/payments/transactions`;

  /** The href of the one row the sidebar marks as current; throws unless exactly one is. */
  function currentRow(): string | null {
    const sidebar = container.querySelector("aside");
    if (sidebar === null) throw new Error("The shell rendered no sidebar");
    return within(sidebar).getByRole("link", { current: "page" }).getAttribute("href");
  }

  // Folding a section is remembered, so a fold here would carry into the next test.
  afterEach(() => window.localStorage.clear());

  it("marks the open page, not its section", async () => {
    await renderAt(TRANSACTIONS);

    expect(currentRow()).toBe(TRANSACTIONS);
  });

  it("hands the mark to the section once it is folded", async () => {
    await renderAt(TRANSACTIONS);

    await act(async () => screen.getByRole("button", { name: "Collapse Payments menu" }).click());

    expect(currentRow()).toBe(`${PROJECT}/payments`);
  });

  it("marks the section on the folded rail", async () => {
    vi.spyOn(workspace, "useDashboardWorkspace").mockReturnValue({
      ...WORKSPACE,
      isSidebarOpen: false,
    });

    await renderAt(TRANSACTIONS);

    expect(currentRow()).toBe(`${PROJECT}/payments`);
  });
});
