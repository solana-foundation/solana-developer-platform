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
  fetchHomeActivity,
  type HomeBalances,
  useHomeActivitySnapshot,
  useHomeBalances,
} from "./home-workspace.data";

const ACTIVITY_PATH = "/api/dashboard/home/activity";
const ADDRESS = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const SNAPSHOT = {
  activityRows: [
    {
      id: "payment-xfr_1",
      createdAt: "2026-10-23T12:00:00.000Z",
      type: "Send",
      token: "USDC",
      tokenMint: null,
      amount: "12.5",
      status: "completed",
      address: ADDRESS,
      explorer: { kind: "address", value: ADDRESS },
      sourceKind: "payments",
    },
  ],
  activityError: null,
  activityNotice: null,
  todaysVolume: {
    transferCount: 1,
    amountByMint: { [USDC_MINT]: "125" },
    complete: true,
    coversDay: true,
  },
  todaysVolumeError: null,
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

describe("fetchHomeActivity", () => {
  it("returns the list and today's volume from one answer", async () => {
    respond(200, { data: SNAPSHOT });

    await expect(fetchHomeActivity()).resolves.toEqual(SNAPSHOT);
  });

  it("rejects an answer without the volume instead of reading it as a $0.00 day", async () => {
    respond(200, { data: { activityRows: [], activityError: null, activityNotice: null } });

    await expect(fetchHomeActivity()).rejects.toThrow();
  });

  it("rejects a row the route could not have built", async () => {
    respond(200, { data: { ...SNAPSHOT, activityRows: [{ id: "payment-xfr_1" }] } });

    await expect(fetchHomeActivity()).rejects.toThrow();
  });

  it("rejects a failed read without the route's text, so each section words its own", async () => {
    respond(500, { error: "client unavailable" });

    await expect(fetchHomeActivity()).rejects.toMatchObject({ message: "" });
  });
});

describe("useHomeActivitySnapshot", () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      SWRConfig,
      { value: { provider: () => new Map(), dedupingInterval: 0 } },
      children
    );
  const reads = (fetchMock: ReturnType<typeof respond>) =>
    fetchMock.mock.calls.filter(([path]) => path === ACTIVITY_PATH).length;

  it("reads on mount, then once a minute", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: SNAPSHOT });
    renderHook(() => useHomeActivitySnapshot(true), { wrapper });

    await vi.advanceTimersByTimeAsync(0);
    expect(reads(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reads(fetchMock)).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads(fetchMock)).toBe(2);
  });

  it("reads nothing while disabled, however long the page stays open", async () => {
    vi.useFakeTimers();
    const fetchMock = respond(200, { data: SNAPSHOT });
    renderHook(() => useHomeActivitySnapshot(false), { wrapper });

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
