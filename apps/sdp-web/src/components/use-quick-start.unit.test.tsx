// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dismissQuickStart,
  invalidateQuickStartStatus,
  type QuickStartStatus,
  quickStartKey,
} from "@/lib/dashboard-quick-start";

const STATUS: QuickStartStatus = {
  hasWallet: true,
  apiKeyCount: 1,
  lastCallAt: null,
};
const QUICK_START_PATH = "/api/dashboard/quick-start";

const mocks = vi.hoisted(() => ({
  workspace: {
    initialQuickStartStatus: null as QuickStartStatus | null,
    sdpEnvironment: "sandbox",
    dashboardAccess: { capabilities: { canManageApiKeys: true } },
    dashboardCacheScope: { userId: "user_q", orgId: "org_q" },
    selectedProjectId: "prj_q" as string | null,
  },
}));

// The viewer's workspace is one ambient input per render; the fetch and SWR layers are real.
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => mocks.workspace,
  useOptionalDashboardWorkspace: () => mocks.workspace,
}));

const { useQuickStart } = await import("./use-quick-start");

// SWR raises `onError` only once a read's failure is committed to the hook, so
// waiting on these entries waits for the read and its React updates to finish:
// a fetch call alone proves the request started, not that the hook answered.
const readFailures: string[] = [];

function wrapper({ children }: { children: ReactNode }) {
  return (
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        onError: (error) => {
          readFailures.push(error.message);
        },
      }}
    >
      {children}
    </SWRConfig>
  );
}

/** What the quick-start route answers: a status, "unknown" (`data: null`), or a failure. */
type Answer = { status: QuickStartStatus | null } | { failure: true };

function answer(reply: Answer) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      "failure" in reply
        ? new Response("{}", { status: 500 })
        : Response.json({ data: reply.status })
    );
}

const statusReads = (spy: ReturnType<typeof answer>) =>
  spy.mock.calls.filter(([path]) => path === QUICK_START_PATH).length;

let orgSequence = 0;
beforeEach(() => {
  window.localStorage.clear();
  readFailures.length = 0;
  mocks.workspace.initialQuickStartStatus = { ...STATUS };
  mocks.workspace.sdpEnvironment = "sandbox";
  mocks.workspace.dashboardAccess.capabilities.canManageApiKeys = true;
  mocks.workspace.dashboardCacheScope = { userId: "user_q", orgId: `org_q_${++orgSequence}` };
  mocks.workspace.selectedProjectId = "prj_q";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useQuickStart", () => {
  it("shows the guide with the server's status, custody done and the first call pending", () => {
    answer({ status: STATUS });
    const { result } = renderHook(() => useQuickStart(), { wrapper });

    expect(result.current.eligible).toBe(true);
    expect(result.current.storageKey).toBe(quickStartKey(mocks.workspace.dashboardCacheScope));
    expect(result.current.steps.map((step) => step.state)).toEqual(["done", "pending"]);
    expect(result.current.visible).toBe(true);
    expect(result.current.complete).toBe(false);
  });

  it("hides itself once every step is done", () => {
    const finished = { ...STATUS, lastCallAt: "2026-09-25T10:00:00Z" };
    mocks.workspace.initialQuickStartStatus = finished;
    answer({ status: finished });
    const { result } = renderHook(() => useQuickStart(), { wrapper });
    expect(result.current.complete).toBe(true);
    expect(result.current.visible).toBe(false);
  });

  it("polls every two minutes until the read that completes the guide", async () => {
    vi.useFakeTimers();
    const spy = answer({ status: { ...STATUS, lastCallAt: "2026-09-25T10:00:00Z" } });
    const { result } = renderHook(() => useQuickStart(), { wrapper });

    await vi.advanceTimersByTimeAsync(119_000);
    expect(statusReads(spy)).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(statusReads(spy)).toBe(1);
    expect(result.current.complete).toBe(true);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(statusReads(spy)).toBe(1);
  });

  it("never polls a guide the page loaded complete", async () => {
    vi.useFakeTimers();
    const finished = { ...STATUS, lastCallAt: "2026-09-25T10:00:00Z" };
    mocks.workspace.initialQuickStartStatus = finished;
    const spy = answer({ status: finished });
    renderHook(() => useQuickStart(), { wrapper });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(statusReads(spy)).toBe(0);
  });

  it("re-reads the status when a flow marks it stale", async () => {
    const spy = answer({ status: STATUS });
    renderHook(() => useQuickStart(), { wrapper });
    // The status arrives with the page; the guide re-reads it only when told it changed.
    expect(statusReads(spy)).toBe(0);

    act(() => invalidateQuickStartStatus());
    await waitFor(() => expect(statusReads(spy)).toBeGreaterThan(0));
  });

  // Greptile (#2727): the wallet step reads the open project, so one project's status must not
  // stand in for another's after a switch.
  it("keeps each project's status apart", async () => {
    mocks.workspace.selectedProjectId = "prj_a";
    const spy = answer({ status: STATUS });
    const { result, rerender } = renderHook(() => useQuickStart(), { wrapper });
    act(() => invalidateQuickStartStatus());
    await waitFor(() => expect(statusReads(spy)).toBeGreaterThan(0));
    expect(result.current.steps.map((step) => step.state)).toEqual(["done", "pending"]);

    const emptyProject = { ...STATUS, hasWallet: false };
    mocks.workspace.selectedProjectId = "prj_b";
    mocks.workspace.initialQuickStartStatus = emptyProject;
    answer({ status: emptyProject });
    rerender();
    await waitFor(() =>
      expect(result.current.steps.map((step) => step.state)).toEqual(["pending", "pending"])
    );
  });

  it("keeps the last known status when a re-read fails", async () => {
    answer({ failure: true });
    const { result } = renderHook(() => useQuickStart(), { wrapper });
    act(() => invalidateQuickStartStatus());
    // "Status kept" means something only once the failed read has finished: the
    // error is committed to the hook and its React updates have landed. The
    // status came from the server seed, so it equals STATUS the whole time.
    await waitFor(() => expect(readFailures).toEqual(["Request failed (500)"]));
    expect(result.current.status).toEqual(STATUS);

    answer({ status: null });
    // The next re-read starts only after the failed one is done, so it reads
    // the unknown answer and not a leftover request.
    act(() => invalidateQuickStartStatus());
    await waitFor(() =>
      expect(readFailures).toEqual(["Request failed (500)", "Quick start status unknown"])
    );
    await waitFor(() => expect(result.current.status).toEqual(STATUS));
  });

  it("recovers when the server's first read failed, once the status can be read again", async () => {
    mocks.workspace.initialQuickStartStatus = null;
    answer({ status: STATUS });
    const { result } = renderHook(() => useQuickStart(), { wrapper });

    expect(result.current.eligible).toBe(true);
    await waitFor(() => expect(result.current.status).toEqual(STATUS));
    expect(result.current.visible).toBe(true);
  });

  it("stops reading once dismissed", () => {
    answer({ status: STATUS });
    const { result } = renderHook(() => useQuickStart(), { wrapper });
    act(() => dismissQuickStart(result.current.storageKey));
    expect(result.current.prefs.dismissed).toBe(true);
    expect(result.current.visible).toBe(false);
  });

  it.each([
    ["production", (w: typeof mocks.workspace) => (w.sdpEnvironment = "production")],
    [
      "no key permission",
      (w: typeof mocks.workspace) => (w.dashboardAccess.capabilities.canManageApiKeys = false),
    ],
    ["no organization", (w: typeof mocks.workspace) => (w.dashboardCacheScope.orgId = "")],
    ["no project", (w: typeof mocks.workspace) => (w.selectedProjectId = null)],
  ])("is not offered with %s", (_, change) => {
    change(mocks.workspace);
    const spy = answer({ status: STATUS });
    const { result } = renderHook(() => useQuickStart(), { wrapper });
    expect(result.current.eligible).toBe(false);
    expect(result.current.visible).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});
