// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { type ComponentProps, useEffect } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardUrlStateProvider, replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import * as integrationGuide from "./earn-integration-guide";
import { EarnWorkspace } from "./earn-workspace";
import * as embeddedYield from "./embedded-yield-dashboard";
import * as holdingsWorkspace from "./holdings/holdings-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

let holdingsMounts = 0;

/** The holdings workspace, as the view it was asked for, counting its mounts. */
function HoldingsStub({ view }: ComponentProps<typeof holdingsWorkspace.EarnHoldingsWorkspace>) {
  useEffect(() => {
    holdingsMounts += 1;
  }, []);
  return <div data-panel="holdings" data-view={view} />;
}

const EARN_URL = "/dashboard/prj_test_sandbox/markets/earn";

function renderAt(search: string) {
  window.history.replaceState(null, "", `${EARN_URL}${search}`);
  return render(
    <EarnWorkspace
      apiBaseUrl={null}
      canImportFireblocks={false}
      hasEarnApiKey={null}
      providerAccess={null}
    />
  ).container;
}

function panel(container: HTMLElement): Record<string, string | undefined> {
  const element = container.querySelector<HTMLElement>("[data-panel]");
  if (element === null) throw new Error("EarnWorkspace rendered no panel");
  return { ...element.dataset };
}

beforeEach(() => {
  holdingsMounts = 0;
  vi.spyOn(holdingsWorkspace, "EarnHoldingsWorkspace").mockImplementation(HoldingsStub);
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
    ["?tab=movements", "movements"],
    // A stale link from before Cash was cut opens Strategies, as the strip does.
    ["?tab=cash", "strategies"],
    ["?tab=unknown", "strategies"],
  ])("renders the holdings workspace's view for %s", (search, view) => {
    expect(panel(renderAt(search))).toEqual({ panel: "holdings", view });
  });

  it("renders Customers with its link to Embed", () => {
    expect(panel(renderAt("?tab=customers"))).toEqual({
      panel: "customers",
      href: "/dashboard/markets/earn?tab=integration",
    });
  });

  it("passes the strategy from the Embed deep link", () => {
    expect(panel(renderAt("?tab=integration&strategy=strat_1"))).toEqual({
      panel: "integration",
      strategy: "strat_1",
    });
  });

  // One holdings workspace serves both tabs, so an open deposit or withdrawal dialog and the
  // reads behind it survive a tab switch.
  it("keeps the holdings workspace mounted across Strategies and Activity", () => {
    const container = renderAt("");

    act(() => replaceDashboardSearchParams({ tab: "movements" }));
    expect(panel(container)).toEqual({ panel: "holdings", view: "movements" });
    act(() => replaceDashboardSearchParams({ tab: null }));
    expect(panel(container)).toEqual({ panel: "holdings", view: "strategies" });

    expect(holdingsMounts).toBe(1);
  });

  // The server renders the tab the request names, so hydration never mounts the Strategies
  // panel, and never starts its holdings reads (and their RPC), on a page opened elsewhere.
  it.each([
    ["?tab=customers", { panel: "customers", href: "/dashboard/markets/earn?tab=integration" }],
    ["?tab=integration&strategy=strat_1", { panel: "integration", strategy: "strat_1" }],
  ])("hydrates %s without mounting the holdings workspace", async (search, expected) => {
    window.history.replaceState(null, "", `${EARN_URL}${search}`);
    setDashboardUrl(`${EARN_URL}${search}`, {});
    const element = (
      <DashboardUrlStateProvider>
        <EarnWorkspace
          apiBaseUrl={null}
          canImportFireblocks={false}
          hasEarnApiKey={null}
          providerAccess={null}
        />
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
    expect(holdingsMounts).toBe(0);
    container.remove();
  });
});
