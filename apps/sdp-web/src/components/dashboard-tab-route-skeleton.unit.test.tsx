import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { DashboardTabRouteSkeleton } from "./dashboard-tab-route-skeleton";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

function renderUnder(pathWithQuery: string): string {
  setDashboardUrl(pathWithQuery, {});
  return renderToStaticMarkup(
    <DashboardTabRouteSkeleton overview={<div data-loading-layout="overview-given" />} />
  );
}

describe("DashboardTabRouteSkeleton", () => {
  beforeEach(() => {
    resetDashboardNavigation();
  });

  it("loads the Playground tab's skeleton when the URL opens the Playground", () => {
    const markup = renderUnder("/dashboard/prj_test_sandbox/wallets?tab=playground");

    expect(markup).toContain('data-loading-layout="api-playground"');
    expect(markup).not.toContain('data-loading-layout="overview-given"');
  });

  it.each([
    "/dashboard/prj_test_sandbox/wallets",
    "/dashboard/prj_test_sandbox/wallets?tab=overview",
  ])("loads the overview it was given under %s", (pathWithQuery) => {
    const markup = renderUnder(pathWithQuery);

    expect(markup).toContain('data-loading-layout="overview-given"');
    expect(markup).not.toContain('data-loading-layout="api-playground"');
  });
});
