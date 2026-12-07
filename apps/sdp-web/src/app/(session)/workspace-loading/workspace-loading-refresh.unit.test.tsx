// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";
import { WorkspaceLoadingRefresh } from "./workspace-loading-refresh";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
const fetchMock = vi.fn();
const ui = () => (
  <I18nProvider locale="en" messages={getMessages("en")}>
    <WorkspaceLoadingRefresh returnTo="/dashboard" />
  </I18nProvider>
);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  resetDashboardNavigation();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});
describe("workspace preparation", () => {
  it("shows a skeleton, then stops polling and offers an explicit retry", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ state: "pending", reason: "sync" }),
    });
    const view = render(ui());
    expect(view.getByRole("status").textContent).toContain("Preparing your SDP workspace");
    expect(view.getByRole("status").classList.contains("sr-only")).toBe(false);
    expect(view.container.querySelector('[data-loading-layout="home"]')).toBeTruthy();
    expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(view.getByRole("status").textContent).toContain("Your workspace is still being set up");
    expect(view.getByRole("status").classList.contains("sr-only")).toBe(false);
    const count = fetchMock.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(count);
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    expect(fetchMock).toHaveBeenCalledTimes(count + 1);
    expect(view.getByRole("status").textContent).toContain("Preparing your SDP workspace");
  });
  it("paints the tab its return path opens, not this page's URL", () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const returnTo = `/dashboard/${SANDBOX_PROJECT.id}/markets/earn?tab=movements`;
    window.history.replaceState(
      null,
      "",
      `/workspace-loading?return_to=${encodeURIComponent(returnTo)}`
    );
    const view = render(
      <I18nProvider locale="en" messages={getMessages("en")}>
        <WorkspaceLoadingRefresh returnTo={returnTo} />
      </I18nProvider>
    );
    expect(view.container.querySelector('[data-loading-layout="earn-movements"]')).toBeTruthy();
    expect(view.container.querySelector('[data-loading-layout="earn-strategies"]')).toBeNull();
  });
  it("navigates without a document reload when the workspace is ready", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ state: "ready", projectId: SANDBOX_PROJECT.id }),
    });
    const view = render(ui());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(dashboardRouter.replace).toHaveBeenCalledExactlyOnceWith("/dashboard");
    expect(view.container.querySelector("[data-shell-loading-skeleton]")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(view.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps permission problems distinct from slow sync", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ state: "pending", reason: "access" }),
    });
    const view = render(ui());
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(view.getByRole("status").textContent).toContain("contact your organization admin");
  });
  it("bounds even a request that never resolves", async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const view = render(ui());
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(view.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
