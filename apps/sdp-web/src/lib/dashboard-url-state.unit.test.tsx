// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { memo } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

import {
  DashboardUrlStateProvider,
  replaceDashboardSearchParams,
  useDashboardTab,
  useDashboardUrlState,
  useSyncDashboardUrlStateWithRouter,
} from "./dashboard-url-state";

const TabReader = memo(function TabReader() {
  return <p>{useDashboardTab() ?? "hub"}</p>;
});

function QueryReader() {
  return <span>{useDashboardUrlState().searchParams.get("q") ?? "none"}</span>;
}

function SyncedShell() {
  useSyncDashboardUrlStateWithRouter();
  return <TabReader />;
}

function navigateWithLink(path: string) {
  window.history.pushState(null, "", path);
  setDashboardUrl(path, {});
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  resetDashboardNavigation();
});

it("shows the tab a `?tab=` link opened on the first navigation", () => {
  window.history.replaceState(null, "", `/dashboard/${SANDBOX_PROJECT.id}`);
  const { rerender } = render(<SyncedShell />);
  expect(screen.getByText("hub")).toBeTruthy();

  act(() => {
    navigateWithLink(`/dashboard/${SANDBOX_PROJECT.id}/integrations?tab=rpc`);
    rerender(<SyncedShell />);
  });

  expect(screen.getByText("rpc")).toBeTruthy();
});

describe("the server render and hydration", () => {
  const RPC_URL = `/dashboard/${SANDBOX_PROJECT.id}/integrations?tab=rpc&q=usdc`;

  it("renders the tab and params the request names inside the provider", () => {
    setDashboardUrl(RPC_URL, {});
    const markup = renderToString(
      <DashboardUrlStateProvider>
        <TabReader />
        <QueryReader />
      </DashboardUrlStateProvider>
    );

    expect(markup).toContain("rpc");
    expect(markup).toContain("usdc");
  });

  it("renders the default tab outside the provider", () => {
    setDashboardUrl(RPC_URL, {});

    expect(renderToString(<TabReader />)).toContain("hub");
  });

  it("hydrates the requested tab with no mismatch, then follows the live URL", async () => {
    setDashboardUrl(RPC_URL, {});
    window.history.replaceState(null, "", RPC_URL);
    const element = (
      <DashboardUrlStateProvider>
        <TabReader />
      </DashboardUrlStateProvider>
    );
    const container = document.createElement("div");
    container.innerHTML = renderToString(element);
    document.body.append(container);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onRecoverableError = vi.fn();

    await act(async () => {
      hydrateRoot(container, element, { onRecoverableError });
    });
    expect(container.textContent).toBe("rpc");
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();

    // The request's search seeds only the server render and hydration.
    act(() => replaceDashboardSearchParams({ tab: "ramps" }));
    expect(container.textContent).toBe("ramps");
    consoleError.mockRestore();
    container.remove();
  });
});
