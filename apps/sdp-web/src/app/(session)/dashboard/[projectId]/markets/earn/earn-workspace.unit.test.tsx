// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { type ComponentProps, useEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as treasuryWorkspace from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/treasury-solutions-workspace";
import * as workspace from "@/contexts/dashboard-workspace-context";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { DashboardUrlStateProvider, replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import * as integrationGuide from "./earn-integration-guide";
import { EarnWorkspace } from "./earn-workspace";
import * as embeddedYield from "./embedded-yield-dashboard";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

let treasuryMounts = 0;

/** The holdings workspace, as the view it was asked for, counting its mounts. */
function TreasuryStub({
  view,
}: ComponentProps<typeof treasuryWorkspace.TreasurySolutionsWorkspace>) {
  useEffect(() => {
    treasuryMounts += 1;
  }, []);
  return <div data-panel="treasury" data-view={view} />;
}

/** The deployment's flags on beta, custody on or off. */
function stubWorkspace(custody: boolean) {
  vi.mocked(vi.spyOn(workspace, "useDashboardWorkspace"), { partial: true }).mockReturnValue({
    dashboardAccess: resolveDashboardAccess("admin"),
    flags: { ...dashboardFlagsAt("beta"), custody },
  });
}

const EARN_URL = "/dashboard/prj_test_sandbox/markets/earn";

function renderAt(search: string) {
  window.history.replaceState(null, "", `${EARN_URL}${search}`);
  return render(<EarnWorkspace apiBaseUrl={null} providerAccess={null} strategyId="strat_1" />)
    .container;
}

function panel(container: HTMLElement): Record<string, string | undefined> {
  const element = container.querySelector<HTMLElement>("[data-panel]");
  if (element === null) throw new Error("EarnWorkspace rendered no panel");
  return { ...element.dataset };
}

beforeEach(() => {
  treasuryMounts = 0;
  stubWorkspace(true);
  vi.spyOn(treasuryWorkspace, "TreasurySolutionsWorkspace").mockImplementation(TreasuryStub);
  vi.spyOn(embeddedYield, "EmbeddedYieldDashboard").mockImplementation(({ integrationHref }) => (
    <div data-panel="customers" data-href={integrationHref} />
  ));
  vi.spyOn(integrationGuide, "EarnIntegrationGuide").mockImplementation(({ strategyId }) => (
    <div data-panel="integration" data-strategy={strategyId} />
  ));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  resetDashboardNavigation();
});

describe("EarnWorkspace", () => {
  it.each([
    ["", "strategies"],
    ["?tab=cash", "cash"],
    ["?tab=movements", "movements"],
    ["?tab=unknown", "strategies"],
  ])("renders the holdings workspace's view for %s", (search, view) => {
    expect(panel(renderAt(search))).toEqual({ panel: "treasury", view });
  });

  it("falls back to Strategies on Cash where custody does not run, as the strip leaves it out", () => {
    stubWorkspace(false);

    expect(panel(renderAt("?tab=cash"))).toEqual({ panel: "treasury", view: "strategies" });
  });

  it("renders Customers with Integrate leading to the Integration tab", () => {
    expect(panel(renderAt("?tab=customers"))).toEqual({
      panel: "customers",
      href: "/dashboard/markets/earn?tab=integration",
    });
  });

  it("renders Integration on the strategy ?strategy= named", () => {
    expect(panel(renderAt("?tab=integration"))).toEqual({
      panel: "integration",
      strategy: "strat_1",
    });
  });

  // One holdings workspace serves the three tabs, so an open deposit or withdrawal dialog and
  // the reads behind it survive a tab switch.
  it("keeps the holdings workspace mounted across Strategies, Cash and Movements", () => {
    const container = renderAt("");

    act(() => replaceDashboardSearchParams({ tab: "cash" }));
    expect(panel(container)).toEqual({ panel: "treasury", view: "cash" });
    act(() => replaceDashboardSearchParams({ tab: "movements" }));
    expect(panel(container)).toEqual({ panel: "treasury", view: "movements" });

    expect(treasuryMounts).toBe(1);
  });

  // The server renders the tab the request names, so hydration never mounts the Strategies
  // panel, and never starts its holdings reads (and their RPC), on a page opened elsewhere.
  it.each([
    ["?tab=customers", { panel: "customers", href: "/dashboard/markets/earn?tab=integration" }],
    ["?tab=integration", { panel: "integration", strategy: "strat_1" }],
  ])("hydrates %s without mounting the holdings workspace", async (search, expected) => {
    window.history.replaceState(null, "", `${EARN_URL}${search}`);
    setDashboardUrl(`${EARN_URL}${search}`, {});
    const element = (
      <DashboardUrlStateProvider>
        <EarnWorkspace apiBaseUrl={null} providerAccess={null} strategyId="strat_1" />
      </DashboardUrlStateProvider>
    );
    const container = document.createElement("div");
    container.innerHTML = renderToString(element);
    // The server drew the requested tab, not Strategies.
    expect(panel(container)).toEqual(expected);
    document.body.append(container);

    await act(async () => {
      hydrateRoot(container, element);
    });

    expect(panel(container)).toEqual(expected);
    expect(treasuryMounts).toBe(0);
    container.remove();
  });
});
