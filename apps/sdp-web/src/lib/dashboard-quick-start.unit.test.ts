// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuickStartStatus } from "./dashboard-quick-start";

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

const status: QuickStartStatus = {
  hasWallet: false,
  apiKeyCount: 0,
  lastCallAt: null,
};

describe("resolveQuickStartSteps", () => {
  it("reads the setup state: custody skipped, no call yet", async () => {
    const { resolveQuickStartSteps, countSettledQuickStartSteps, isQuickStartComplete } =
      await import("./dashboard-quick-start");
    const steps = resolveQuickStartSteps({
      status,
      skipped: { custody: Date.parse("2026-09-25T09:00:00.000Z") },
    });
    expect(steps).toEqual([
      { id: "custody", state: "skipped" },
      { id: "first-call", state: "pending" },
    ]);
    expect(countSettledQuickStartSteps(steps)).toBe(1);
    expect(isQuickStartComplete(steps)).toBe(false);
  });

  it("lets a connected provider win over an earlier skip", async () => {
    const { resolveQuickStartSteps } = await import("./dashboard-quick-start");
    const steps = resolveQuickStartSteps({
      status: { ...status, hasWallet: true },
      skipped: { custody: Date.parse("2026-09-20T09:00:00.000Z") },
    });
    expect(steps[0]).toEqual({ id: "custody", state: "done" });
  });

  it("completes only when every signal is in, not when steps are skipped", async () => {
    const { resolveQuickStartSteps, isQuickStartComplete } = await import(
      "./dashboard-quick-start"
    );
    const skipped = resolveQuickStartSteps({
      status: { ...status, lastCallAt: "2026-09-25T09:30:00.000Z", apiKeyCount: 1 },
      skipped: { custody: Date.parse("2026-09-25T09:00:00.000Z") },
    });
    expect(isQuickStartComplete(skipped)).toBe(false);
    const done = resolveQuickStartSteps({
      status: {
        ...status,
        hasWallet: true,
        lastCallAt: "2026-09-25T09:30:00.000Z",
        apiKeyCount: 1,
      },
      skipped: {},
    });
    expect(isQuickStartComplete(done)).toBe(true);
  });
});

describe("quick start preferences", () => {
  const key = "sdp:quick-start:v3:user:org";

  it("persists dismissal, folding and skips across a fresh page load", async () => {
    const firstPage = await import("./dashboard-quick-start");
    firstPage.skipQuickStartStep(key, "custody", new Date("2026-09-25T09:00:00.000Z"));
    firstPage.setQuickStartCollapsed(key, "sidebar", true);
    firstPage.dismissQuickStart(key);
    vi.resetModules();
    const nextPage = await import("./dashboard-quick-start");
    expect(nextPage.readQuickStartPrefs(key)).toEqual({
      dismissed: true,
      collapsed: false,
      sidebarCollapsed: true,
      skippedAtMs: { custody: Date.parse("2026-09-25T09:00:00.000Z") },
    });
    nextPage.resumeQuickStart(key);
    expect(nextPage.readQuickStartPrefs(key)).toMatchObject({
      dismissed: false,
      sidebarCollapsed: false,
      skippedAtMs: { custody: Date.parse("2026-09-25T09:00:00.000Z") },
    });
  });

  it("uses a new preferences key and writes skip times in Unix milliseconds", async () => {
    const custody = new Date("2026-09-25T09:00:00.000Z");
    window.localStorage.setItem(
      "sdp:quick-start:v2:user:org",
      JSON.stringify({ dismissed: true, skipped: { custody: custody.toISOString() } })
    );
    const guide = await import("./dashboard-quick-start");
    expect(guide.quickStartKey({ userId: "user", orgId: "org" })).toBe(key);
    expect(guide.readQuickStartPrefs(key)).toEqual(guide.EMPTY_QUICK_START_PREFS);
    guide.skipQuickStartStep(key, "custody", custody);
    expect(JSON.parse(window.localStorage.getItem(key) ?? "{}")).toEqual({
      dismissed: false,
      collapsed: false,
      sidebarCollapsed: false,
      skippedAtMs: { custody: custody.getTime() },
    });
  });

  it("returns the same snapshot until the stored value changes", async () => {
    const guide = await import("./dashboard-quick-start");
    const first = guide.readQuickStartPrefs(key);
    expect(guide.readQuickStartPrefs(key)).toBe(first);
    guide.setQuickStartCollapsed(key, "overview", true);
    expect(guide.readQuickStartPrefs(key)).not.toBe(first);
  });

  it("ignores a corrupt stored value", async () => {
    window.localStorage.setItem(key, "{not json");
    const guide = await import("./dashboard-quick-start");
    expect(guide.readQuickStartPrefs(key)).toBe(guide.EMPTY_QUICK_START_PREFS);
  });

  it("ignores an out-of-range skip time and keeps other preferences", async () => {
    window.localStorage.setItem(
      key,
      JSON.stringify({ dismissed: true, skippedAtMs: { custody: Number.MAX_SAFE_INTEGER } })
    );
    const guide = await import("./dashboard-quick-start");
    expect(guide.readQuickStartPrefs(key)).toEqual({
      ...guide.EMPTY_QUICK_START_PREFS,
      dismissed: true,
    });
  });

  it("keeps working for the session when storage is blocked", async () => {
    const guide = await import("./dashboard-quick-start");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    guide.dismissQuickStart(key);
    expect(guide.readQuickStartPrefs(key).dismissed).toBe(true);
  });

  it("notifies subscribers when another tab changes the guide", async () => {
    const guide = await import("./dashboard-quick-start");
    const onChange = vi.fn();
    const unsubscribe = guide.subscribeQuickStart(onChange);
    window.localStorage.setItem(key, JSON.stringify({ dismissed: true }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(guide.readQuickStartPrefs(key).dismissed).toBe(true);
    unsubscribe();
  });

  it("tells a mounted guide its status is stale", async () => {
    const guide = await import("./dashboard-quick-start");
    const onStale = vi.fn();
    const unsubscribe = guide.subscribeQuickStartStatusStale(onStale);
    guide.invalidateQuickStartStatus();
    expect(onStale).toHaveBeenCalledTimes(1);
    unsubscribe();
    guide.invalidateQuickStartStatus();
    expect(onStale).toHaveBeenCalledTimes(1);
  });
});
