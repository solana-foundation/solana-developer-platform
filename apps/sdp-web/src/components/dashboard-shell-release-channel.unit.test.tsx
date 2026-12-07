// @vitest-environment jsdom

import {
  isModuleInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  type SdpModule,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProjectNotFound from "@/app/(session)/dashboard/[projectId]/not-found";
import { useHeaderTabCount, useHiddenHeaderTabs } from "@/components/dashboard-header-tabs";
import * as quickStart from "@/components/dashboard-quick-start";
import { DashboardShell } from "@/components/dashboard-shell";
import * as languagePicker from "@/components/language-picker";
import * as networkDebugPanel from "@/components/network-debug-panel";
import * as sentryUserContext from "@/components/sentry-user-context";
import * as sidebarUserMenu from "@/components/sidebar-user-menu";
import * as workspaceSwitcher from "@/components/workspace-switcher";
import * as workspace from "@/contexts/dashboard-workspace-context";
import type { DashboardFlags } from "@/flags/dashboard";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { setDashboardUrl } from "@/test/dashboard-navigation";
import { PRODUCTION_PROJECT, SANDBOX_PROJECT } from "@/test/projects";
import { dashboardFlagsAt } from "@/test/release-channel-flags";

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isSignedIn: true, orgId: "org-release-channel" }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: null }),
}));

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const PROJECT = `/dashboard/${SANDBOX_PROJECT.id}`;
const MESSAGES = getMessages("en");

Element.prototype.scrollIntoView = () => {};

type DashboardWorkspace = ReturnType<typeof workspace.useDashboardWorkspace>;

/** The shell's workspace: an admin on the sandbox Project with the sidebar open. */
function workspaceFor(flags: DashboardFlags): DashboardWorkspace {
  return {
    initialQuickStartStatus: null,
    dashboardAccess: resolveDashboardAccess("admin"),
    flags,
    dashboardCacheScope: { orgId: "org-release-channel", userId: "user-release-channel" },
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
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(workspace, "useOptionalDashboardWorkspace").mockReturnValue(undefined);
  // Chrome with its own data reads, none of which lists a module.
  vi.spyOn(workspaceSwitcher, "WorkspaceSwitcher").mockReturnValue(<span />);
  vi.spyOn(sidebarUserMenu, "SidebarUserMenu").mockReturnValue(<span />);
  vi.spyOn(quickStart, "DashboardQuickStart").mockReturnValue(<span />);
  vi.spyOn(networkDebugPanel, "NetworkDebugPanel").mockReturnValue(<span />);
  vi.spyOn(sentryUserContext, "SentryUserContext").mockReturnValue(null);
  vi.spyOn(languagePicker, "LanguagePicker").mockReturnValue(<span />);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function shell(flags: DashboardFlags, page: ReactNode) {
  vi.spyOn(workspace, "useDashboardWorkspace").mockReturnValue(workspaceFor(flags));
  return (
    <I18nProvider locale="en" messages={MESSAGES}>
      <DashboardShell flags={flags}>{page}</DashboardShell>
    </I18nProvider>
  );
}

function IntegrationsPageNamingNoHiddenFamily() {
  useHiddenHeaderTabs([]);
  return <div />;
}

function EarnPageCountingStrategies({ count }: { count: number }) {
  useHeaderTabCount("strategies", count, count === 1 ? "needs action" : "need action");
  return <div />;
}

function required<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`The shell rendered no ${what}`);
  return value;
}

function hrefs(anchors: Iterable<Element>): string[] {
  return [...anchors].map((anchor) => required(anchor.getAttribute("href"), "link href"));
}

function runs(releaseChannel: SdpReleaseChannel, module: SdpModule): boolean {
  return isModuleInReleaseChannel(releaseChannel, module, SDP_RAMP_PROVIDER_MATURITY);
}

/**
 * The navigation links each module owns. A module is listed iff its release channel runs it,
 * checked in both directions so a selector that stopped matching cannot pass as "absent".
 */
const MODULE_LINKS: readonly (readonly [SdpModule, string])[] = [
  ["custody", `${PROJECT}/wallets`],
  ["payments", `${PROJECT}/payments`],
  ["issuance", `${PROJECT}/issuance`],
  ["markets", `${PROJECT}/markets`],
  ["earn", `${PROJECT}/markets/earn`],
  ["dvp", `${PROJECT}/markets/dvp`],
  ["helius_rings", `${PROJECT}/helius-rings`],
  ["subscriptions", `${PROJECT}/payments/subscriptions`],
];

const INTEGRATION_FAMILY_TABS: readonly (readonly [SdpModule, string])[] = [
  ["custody", "Custody"],
  ["ramps", "Ramps"],
  ["compliance", "Compliance"],
];

// Each opens its own subnav, so the sidebar lists that section's children.
const PATHS = [`${PROJECT}/markets`, `${PROJECT}/payments/transactions`];

function sidebarLinks(flags: DashboardFlags): Set<string> {
  const links = new Set<string>();
  for (const path of PATHS) {
    setDashboardUrl(path, {});
    const root = document.createElement("div");
    root.innerHTML = renderToStaticMarkup(shell(flags, <div />));
    const sidebar = required(root.querySelector("aside"), "sidebar");
    for (const href of hrefs(sidebar.querySelectorAll("a[href]"))) links.add(href);
  }
  return links;
}

function renderIntegrations(flags: DashboardFlags, page: ReactNode): HTMLElement {
  setDashboardUrl(`${PROJECT}/integrations`, {});
  return render(shell(flags, page)).container;
}

function integrationsHeaderTabs(flags: DashboardFlags): string[] {
  const container = renderIntegrations(flags, <IntegrationsPageNamingNoHiddenFamily />);
  return [...container.querySelectorAll('[role="tab"]')].map((tab) =>
    required(tab.textContent, "tab label")
  );
}

describe("dashboard navigation on each release channel", () => {
  it.each(SDP_RELEASE_CHANNEL_NAMES)("lists only %s's modules", (releaseChannel) => {
    const links = sidebarLinks(dashboardFlagsAt(releaseChannel));

    for (const [module, href] of MODULE_LINKS) {
      expect(links.has(href), `${module} ${href}`).toBe(runs(releaseChannel, module));
    }
  });

  it.each(SDP_RELEASE_CHANNEL_NAMES)(
    "offers an Integrations tab for each family %s runs, RPC always",
    (releaseChannel) => {
      const tabs = integrationsHeaderTabs(dashboardFlagsAt(releaseChannel));

      expect(tabs).toContain("All");
      expect(tabs).toContain("RPC");
      for (const [module, label] of INTEGRATION_FAMILY_TABS) {
        expect(tabs.includes(label), `${module} ${label}`).toBe(runs(releaseChannel, module));
      }
    }
  );

  it("holds the Integrations tab row behind a placeholder until the page names its families", () => {
    const container = renderIntegrations(dashboardFlagsAt("stable"), <div />);

    expect(container.querySelector('[data-header-tabs-placeholder="true"]')).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });
});

describe("Earn in the shell", () => {
  function renderEarn(flags: DashboardFlags): HTMLElement {
    setDashboardUrl(`${PROJECT}/markets/earn`, {});
    return render(shell(flags, <div />)).container;
  }

  it("names Earn as Beta in the rail and beside its title", () => {
    const container = renderEarn(dashboardFlagsAt("beta"));

    const railLink = required(
      container.querySelector(`aside a[href="${PROJECT}/markets/earn"]`),
      "Earn rail link"
    );
    expect(railLink.textContent).toBe("EarnBeta");
    const title = required(container.querySelector("h1"), "page title");
    expect(title.textContent).toBe("Earn");
    expect(title.parentElement?.textContent).toBe("EarnBeta");
  });

  // Earn off, DvP on: Markets still runs, so `markets/earn` is the in-shell 404 (no rail link).
  it("titles the 404 Earn's layout serves where Earn is off without Earn's Beta badge", () => {
    setDashboardUrl(`${PROJECT}/markets/earn`, {});
    const container = render(
      shell({ ...dashboardFlagsAt("experimental"), earn: false }, <ProjectNotFound />)
    ).container;

    expect(container.querySelector(`aside a[href="${PROJECT}/markets/earn"]`)).toBeNull();
    const title = required(container.querySelector("h1"), "page title");
    expect(title.textContent).toBe("Page not found");
    expect(title.parentElement?.textContent).not.toContain("Beta");
  });

  it.each([true, false])(
    "draws Earn's four view tabs whether custody runs or not (%s)",
    (custody) => {
      const container = renderEarn({ ...dashboardFlagsAt("beta"), custody });

      const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
      expect(tabs).toEqual(["Strategies", "Movements", "Customers", "Integration"]);
    }
  );

  it("counts beside the Strategies tab while its page sets a count, and none at zero or after", () => {
    setDashboardUrl(`${PROJECT}/markets/earn`, {});
    const flags = dashboardFlagsAt("beta");
    const view = render(shell(flags, <EarnPageCountingStrategies count={2} />));
    expect(screen.getByRole("tab", { name: "Strategies 2 need action" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Movements" })).toBeTruthy();

    view.rerender(shell(flags, <EarnPageCountingStrategies count={1} />));
    expect(screen.getByRole("tab", { name: "Strategies 1 needs action" })).toBeTruthy();

    view.rerender(shell(flags, <EarnPageCountingStrategies count={0} />));
    expect(screen.getByRole("tab", { name: "Strategies" }).textContent).toBe("Strategies");

    view.rerender(shell(flags, <EarnPageCountingStrategies count={3} />));
    // A page that unmounts takes its count with it.
    view.rerender(shell(flags, <div />));
    expect(screen.getByRole("tab", { name: "Strategies" }).textContent).toBe("Strategies");
  });
});
