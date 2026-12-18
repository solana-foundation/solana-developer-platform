// @vitest-environment jsdom

import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { SANDBOX_PROJECT } from "@/test/projects";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import {
  fetchTodaysVolume,
  type HomeBalances,
  startOfViewersDay,
  useHomeBalances,
  useTodaysVolumeSummary,
} from "./home-workspace.data";

const SUMMARY_PATH = "/api/dashboard/payments/transactions/summary";
const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const SUMMARY = {
  totals: [{ token: USDC_MINT, amount: "125", transactionCount: 1 }],
  transactionCount: 1,
  withoutAmountCount: 0,
  depositSync: { status: "current", syncedAt: "2026-10-23T11:59:00.000Z" },
};

function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(
    async (_path: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  setWindowPathname(`/dashboard/${SANDBOX_PROJECT.id}`);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  restoreWindowLocation();
  vi.unstubAllGlobals();
});

describe("startOfViewersDay", () => {
  it("is the viewer's local midnight, as an instant", () => {
    const now = new Date(2026, 9, 23, 15, 30);
    const start = new Date(startOfViewersDay(now));

    expect(start.getTime()).toBe(new Date(2026, 9, 23).getTime());
    expect(startOfViewersDay(now)).toMatch(/Z$/);
  });
});

describe("fetchTodaysVolume", () => {
  it("asks the ledger for today's payments from the viewer's midnight", async () => {
    const fetchMock = respond(200, { data: SUMMARY });

    await expect(fetchTodaysVolume()).resolves.toEqual(SUMMARY);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]), "http://localhost");
    expect(url.pathname).toBe(SUMMARY_PATH);
    expect(url.searchParams.get("module")).toBe("payments");
    expect(url.searchParams.get("createdAtFrom")).toBe(startOfViewersDay());
  });

  it("rejects an answer without totals instead of reading it as a $0.00 day", async () => {
    respond(200, { data: { transactionCount: 0 } });

    await expect(fetchTodaysVolume()).rejects.toThrow();
  });

  it("rejects a failed read without the route's text, so each section words its own", async () => {
    respond(500, { error: "client unavailable" });

    await expect(fetchTodaysVolume()).rejects.toMatchObject({ message: "" });
  });
});

describe("useTodaysVolumeSummary", () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      SWRConfig,
      { value: { provider: () => new Map(), dedupingInterval: 0 } },
      children
    );
  const reads = (fetchMock: ReturnType<typeof respond>) =>
    fetchMock.mock.calls.filter(([path]) => path.startsWith(SUMMARY_PATH)).length;

  it("reads on mount, then once a minute", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: SUMMARY });
    renderHook(() => useTodaysVolumeSummary(true), { wrapper });

    await vi.advanceTimersByTimeAsync(0);
    expect(reads(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reads(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads(fetchMock)).toBe(2);
  });

  // Recent activity watches an update for Home, and the two reads share one rate limit.
  it("reads once a minute while deposits are updating, leaving the watch to Recent activity", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, {
      data: { ...SUMMARY, depositSync: { status: "updating", syncedAt: null } },
    });
    // Under the dashboard's 10 s dedupe, as Home runs it. Reading `data`, as Home does, is what
    // re-renders the hook onto the faster cadence.
    const dashboardWrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        SWRConfig,
        { value: { ...DASHBOARD_SWR_CONFIG, provider: () => new Map() } },
        children
      );
    renderHook(() => useTodaysVolumeSummary(true).data, { wrapper: dashboardWrapper });

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(reads(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(48_000);
    expect(reads(fetchMock)).toBe(2);
  });

  it("reads nothing while disabled, however long the page stays open", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: SUMMARY });
    renderHook(() => useTodaysVolumeSummary(false), { wrapper });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads(fetchMock)).toBe(0);
  });
});

describe("useHomeBalances", () => {
  const BALANCES_PATH = "/api/dashboard/wallets/aggregate";
  const SERVER: HomeBalances = {
    totalBalance: 0,
    totalBalanceError: null,
    balances: [{ token: "SOL", mint: "SOL", amount: "0", uiAmount: "0", decimals: 9 }],
    walletCount: 2,
  };
  const FUNDED = {
    walletCount: 2,
    balances: [
      {
        token: "USDC",
        mint: USDC_MINT,
        amount: "199884508",
        uiAmount: "199.884508",
        decimals: 6,
        usdPrice: 1,
        usdValue: 199.884508,
      },
    ],
  };
  // The dashboard's own defaults (keepPreviousData, errorRetryCount), as the page runs.
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      SWRConfig,
      { value: { ...DASHBOARD_SWR_CONFIG, provider: () => new Map() } },
      children
    );
  const reads = (fetchMock: ReturnType<typeof respond>) =>
    fetchMock.mock.calls.filter(([path]) => path === BALANCES_PATH).length;

  it("shows the server's read, then a re-read every 30 s while the page stays open", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: { aggregate: FUNDED } });
    const { result } = renderHook(() => useHomeBalances(SERVER, 1), { wrapper });

    await vi.advanceTimersByTimeAsync(0);
    expect(reads(fetchMock)).toBe(0);
    expect(result.current).toEqual({ ...SERVER, stale: false });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(fetchMock)).toBe(1);
    expect(result.current).toMatchObject({ totalBalance: 199.884508, totalBalanceError: null });
    expect(result.current.balances).toEqual(FUNDED.balances);
  });

  it("re-reads when the window comes back into focus", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: { aggregate: FUNDED } });
    const { result } = renderHook(() => useHomeBalances(SERVER, 1), { wrapper });

    // Past the dashboard's 15 s focus throttle, before the first 30 s read.
    await vi.advanceTimersByTimeAsync(20_000);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads(fetchMock)).toBe(1);
    expect(result.current.totalBalance).toBe(199.884508);
  });

  it("keeps the last good read when a re-read fails", async () => {
    vi.useFakeTimers();
    respond(200, { data: { aggregate: FUNDED } });
    const { result } = renderHook(() => useHomeBalances(SERVER, 1), { wrapper });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(result.current.totalBalance).toBe(199.884508);

    expect(result.current.stale).toBe(false);

    respond(503, { error: { message: "unavailable" } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(result.current).toMatchObject({ totalBalance: 199.884508, stale: true });
  });

  it("keeps reading every 30 s through an outage and recovers", async () => {
    vi.useFakeTimers();
    let fetchMock = respond(503, { error: { message: "unavailable" } });
    const { result } = renderHook(() => useHomeBalances(SERVER, 1), { wrapper });
    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(reads(fetchMock)).toBeGreaterThanOrEqual(4);
    expect(result.current).toEqual({ ...SERVER, stale: true });

    fetchMock = respond(200, { data: { aggregate: FUNDED } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(fetchMock)).toBe(1);
    expect(result.current).toMatchObject({ totalBalance: 199.884508, stale: false });
  });

  it("reads once per 30 s after focus returns during an outage, however often", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(503, { error: { message: "unavailable" } });
    renderHook(() => useHomeBalances(SERVER, 1), { wrapper });
    await vi.advanceTimersByTimeAsync(30_000);
    for (let focus = 0; focus < 5; focus += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(16_000);
      });
    }

    const before = reads(fetchMock);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(reads(fetchMock) - before).toBe(3);
  });

  it("keeps a re-read across a remount on the same cache when the next one fails", async () => {
    vi.useFakeTimers();
    const cache = new Map();
    const sharedWrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        SWRConfig,
        { value: { ...DASHBOARD_SWR_CONFIG, provider: () => cache } },
        children
      );
    respond(200, { data: { aggregate: FUNDED } });
    const first = renderHook(() => useHomeBalances(SERVER, 1), { wrapper: sharedWrapper });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.result.current.totalBalance).toBe(199.884508);
    first.unmount();

    respond(503, { error: { message: "unavailable" } });
    const second = renderHook(() => useHomeBalances(SERVER, 1), { wrapper: sharedWrapper });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.result.current.totalBalance).toBe(199.884508);
  });

  it("shows a newer server read over an earlier re-read", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: { aggregate: FUNDED } });
    const { result, rerender } = renderHook(
      ({ server, readAtMs }: { server: HomeBalances; readAtMs: number }) =>
        useHomeBalances(server, readAtMs),
      { wrapper, initialProps: { server: SERVER, readAtMs: 1 } }
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(result.current.totalBalance).toBe(199.884508);

    const refreshed: HomeBalances = { ...SERVER, totalBalance: 250 };
    rerender({ server: refreshed, readAtMs: 2 });
    expect(result.current).toEqual({ ...refreshed, stale: false });
    // The new server read is fresh: the next read waits for the interval.
    const readsAfterRefresh = reads(fetchMock);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads(fetchMock)).toBe(readsAfterRefresh);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(fetchMock)).toBe(readsAfterRefresh + 1);
  });

  it("reads nothing without a server read to keep current", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: { aggregate: FUNDED } });
    const { result } = renderHook(() => useHomeBalances(SERVER, null), { wrapper });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reads(fetchMock)).toBe(0);
    expect(result.current).toEqual({ ...SERVER, stale: false });
  });
});
