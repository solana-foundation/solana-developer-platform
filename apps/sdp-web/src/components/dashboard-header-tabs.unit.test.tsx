// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { stubMatchMedia } from "@/test/media-queries";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { DashboardHeaderTabs } from "./dashboard-header-tabs";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const PAYMENTS_TABS = [
  { id: "overview", label: "Overview" },
  { id: "activity", label: "Activity" },
  { id: "playground", label: "API Playground", desktopOnly: true },
];

beforeEach(() => {
  resetDashboardNavigation();
  // A phone: the tabs' narrow-screen query matches.
  stubMatchMedia((query) => query.includes("max-width: 767px"));
  // jsdom lays nothing out; the strip brings its selected tab into view.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
});

describe("DashboardHeaderTabs on a phone", () => {
  it("keeps a content tab open and leaves out a desktop-only one", async () => {
    setWindowPathname("/dashboard/prj_test_sandbox/payments?tab=activity");
    render(<DashboardHeaderTabs tabs={PAYMENTS_TABS} hideOnMobile={false} />);

    await waitFor(() => expect(screen.queryByRole("tab", { name: "API Playground" })).toBeNull());
    expect(screen.getByRole("tab", { name: "Activity" }).getAttribute("aria-selected")).toBe(
      "true"
    );
    expect(window.location.search).toBe("?tab=activity");
  });

  it("snaps a desktop-only tab back to the default", async () => {
    setWindowPathname("/dashboard/prj_test_sandbox/payments?tab=playground");
    render(<DashboardHeaderTabs tabs={PAYMENTS_TABS} hideOnMobile={false} />);

    await waitFor(() => expect(window.location.search).toBe(""));
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe(
      "true"
    );
  });
});
