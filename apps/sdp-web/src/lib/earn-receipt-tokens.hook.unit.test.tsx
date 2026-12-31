// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { HOLDINGS_SHELF_REFRESH_MS } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/use-holdings-summary";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { testEarnStrategy } from "@/test/earn-strategies";
import { FreshSWRCache } from "@/test/swr";
import {
  useEarnReceiptDepositMints,
  useEarnReceiptTokens,
  useProjectEarnHoldings,
  useProjectValuedBalances,
  useWalletEarnHoldings,
  useWalletValuedBalances,
} from "./earn-receipt-tokens";

vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: workspace.projectId }) }));
const workspace = vi.hoisted(() => ({ projectId: "prj_one", earn: true }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ flags: { markets: true, earn: workspace.earn } }),
}));

const shares = (uiAmount: string): CustodyWalletTokenBalance => ({
  token: "ShareMint",
  mint: "ShareMint",
  amount: uiAmount,
  uiAmount,
  decimals: 6,
});

function position(shareMint: string, count: string) {
  return {
    id: `position_${shareMint}`,
    provider: "kamino",
    providerReference: "vault",
    label: `Vault ${shareMint}`,
    tokenMint: "UsdcMint",
    shareMint,
    createdAt: "2026-12-07T00:00:00.000Z",
    closedAt: null,
    feeSponsored: false,
    shares: count,
    tokenValue: count,
    source: { walletId: "cwlt_one" },
    costBasisKnown: true,
    costBasis: count,
    earned: "0",
  };
}

/** A fresh cache under the dashboard's own SWR config (`keepPreviousData` and its dedupe). */
function DashboardSWR({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>{children}</SWRConfig>
  );
}

function servePositions(...shareCounts: string[]) {
  const spy = vi.spyOn(earnDashboardClient, "positions");
  for (const count of shareCounts) {
    spy.mockResolvedValueOnce({
      positions: [position("ShareMint", count)],
      hasMore: false,
      nextCursor: null,
      coverage: "sdp_tracked_positions",
    });
  }
  return spy;
}

afterEach(() => {
  workspace.projectId = "prj_one";
  workspace.earn = true;
  cleanup();
  vi.restoreAllMocks();
});

describe("useWalletEarnHoldings", () => {
  it("reads once while the share balance matches", async () => {
    const positions = servePositions("15");
    const { result } = renderHook(() => useWalletEarnHoldings("cwlt_one", [shares("15")]), {
      wrapper: FreshSWRCache,
    });
    await waitFor(() => expect(result.current.get("ShareMint")?.shares).toBe("15"));
    expect(positions).toHaveBeenCalledOnce();
  });

  it("reads every page of a wallet's holdings", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => position(`Mint${index}`, "1"));
    const positions = vi
      .spyOn(earnDashboardClient, "positions")
      .mockResolvedValueOnce({
        positions: firstPage,
        hasMore: true,
        nextCursor: "cursor_one",
        coverage: "sdp_tracked_positions",
      })
      .mockResolvedValueOnce({
        positions: [position("LaterMint", "2")],
        hasMore: false,
        nextCursor: null,
        coverage: "sdp_tracked_positions",
      });
    const { result } = renderHook(() => useWalletEarnHoldings("cwlt_one"), {
      wrapper: FreshSWRCache,
    });
    await waitFor(() => expect(result.current.get("LaterMint")?.label).toBe("Vault LaterMint"));
    expect(result.current.size).toBe(101);
    expect(positions).toHaveBeenLastCalledWith({
      walletId: "cwlt_one",
      limit: 100,
      before: "cursor_one",
    });
  });

  // A second deposit pushes a new share count while the holding is cached.
  it("reads again when the share balance changes, once per new count", async () => {
    const positions = servePositions("15", "20", "20");
    const { result, rerender } = renderHook(
      ({ balances }) => useWalletEarnHoldings("cwlt_one", balances),
      { wrapper: FreshSWRCache, initialProps: { balances: [shares("15")] } }
    );
    await waitFor(() => expect(result.current.get("ShareMint")?.shares).toBe("15"));

    rerender({ balances: [shares("20")] });
    await waitFor(() => expect(result.current.get("ShareMint")?.shares).toBe("20"));
    expect(positions).toHaveBeenCalledTimes(2);

    // Shares in a pending withdrawal never match the position: one read, not a loop.
    rerender({ balances: [shares("12")] });
    await waitFor(() => expect(positions).toHaveBeenCalledTimes(3));
    rerender({ balances: [shares("12")] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(positions).toHaveBeenCalledTimes(3);
  });
});

describe("useProjectEarnHoldings", () => {
  const WALLETS = [{ id: "cwlt_one", publicKey: "AddressOne" }];
  const usdc: CustodyWalletTokenBalance = {
    token: "USDC",
    mint: "UsdcMint",
    amount: "10000000",
    uiAmount: "10",
    decimals: 6,
    usdPrice: 1,
    usdValue: 10,
  };

  it("makes no read while every held token is priced", async () => {
    const positions = servePositions("15");
    const { result } = renderHook(() => useProjectEarnHoldings([usdc], WALLETS), {
      wrapper: FreshSWRCache,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(positions).not.toHaveBeenCalled();
    expect(result.current.size).toBe(0);
  });

  // A first deposit adds an unpriced receipt token; a read cached before it must not answer.
  it("reads fresh positions when a new unpriced token appears", async () => {
    const positions = servePositions("15");
    const { result, rerender } = renderHook(
      ({ balances }) => useProjectEarnHoldings(balances, WALLETS),
      { wrapper: FreshSWRCache, initialProps: { balances: [usdc] } }
    );
    rerender({ balances: [usdc, shares("15")] });
    await waitFor(() => expect(result.current.get("ShareMint")?.tokenValue).toBe("15"));
    expect(positions).toHaveBeenCalledWith({ sourceType: "wallet", limit: 100 });
  });

  it("drops the valuation when a refresh fails, and recovers on the next share change", async () => {
    const positions = servePositions("15");
    positions.mockRejectedValueOnce(new Error("Earn is down"));
    const { result, rerender } = renderHook(
      ({ balances }) => useProjectEarnHoldings(balances, WALLETS),
      { wrapper: FreshSWRCache, initialProps: { balances: [usdc, shares("15")] } }
    );
    await waitFor(() => expect(result.current.get("ShareMint")?.tokenValue).toBe("15"));
    // The share count moves, so the hook reads again, and that read fails.
    rerender({ balances: [usdc, shares("20")] });
    await waitFor(() => expect(result.current.size).toBe(0));
    expect(positions).toHaveBeenCalledTimes(2);

    // A later share change reads again, and a good read brings the value back.
    positions.mockResolvedValueOnce({
      positions: [position("ShareMint", "25")],
      hasMore: false,
      nextCursor: null,
      coverage: "sdp_tracked_positions",
    });
    rerender({ balances: [usdc, shares("25")] });
    await waitFor(() => expect(result.current.get("ShareMint")?.tokenValue).toBe("25"));
    expect(positions).toHaveBeenCalledTimes(3);
  });

  const page = (count: string) => ({
    positions: [position("ShareMint", count)],
    hasMore: false,
    nextCursor: null,
    coverage: "sdp_tracked_positions" as const,
  });

  it("recovers from a failed first read when the shares change", async () => {
    const positions = vi
      .spyOn(earnDashboardClient, "positions")
      .mockRejectedValueOnce(new Error("Earn is down"))
      .mockResolvedValueOnce(page("20"));
    const { result, rerender } = renderHook(
      ({ balances }) => useProjectEarnHoldings(balances, WALLETS),
      { wrapper: FreshSWRCache, initialProps: { balances: [usdc, shares("15")] } }
    );
    await waitFor(() => expect(positions).toHaveBeenCalledOnce());
    // The failure itself is not retried at once: it waits for a change.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(positions).toHaveBeenCalledOnce();
    expect(result.current.size).toBe(0);

    rerender({ balances: [usdc, shares("20")] });
    await waitFor(() => expect(result.current.get("ShareMint")?.tokenValue).toBe("20"));
    expect(positions).toHaveBeenCalledTimes(2);
  });

  it("reads again on focus after a failed read", async () => {
    const positions = vi
      .spyOn(earnDashboardClient, "positions")
      .mockRejectedValueOnce(new Error("Earn is down"))
      .mockResolvedValueOnce(page("15"));
    const noThrottle = ({ children }: { children: ReactNode }) => (
      <SWRConfig
        value={{ provider: () => new Map(), dedupingInterval: 0, focusThrottleInterval: 0 }}
      >
        {children}
      </SWRConfig>
    );
    const { result } = renderHook(() => useProjectEarnHoldings([usdc, shares("15")], WALLETS), {
      wrapper: noThrottle,
    });
    await waitFor(() => expect(positions).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 50));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.get("ShareMint")?.tokenValue).toBe("15"));
    expect(positions).toHaveBeenCalledTimes(2);
  });
});

describe("valued balances", () => {
  const WALLETS = [{ id: "cwlt_one", publicKey: "AddressOne" }];
  const usdc: CustodyWalletTokenBalance = {
    token: "USDC",
    mint: "UsdcMint",
    amount: "10000000",
    uiAmount: "10",
    decimals: 6,
    usdPrice: 1,
    usdValue: 10,
  };

  it("values the project's receipt tokens, and says so while the first read is in flight", async () => {
    servePositions("15");
    const { result } = renderHook(() => useProjectValuedBalances([usdc, shares("15")], WALLETS), {
      wrapper: FreshSWRCache,
    });
    expect(result.current.valuing).toBe(true);
    await waitFor(() => expect(result.current.valuing).toBe(false));
    expect(result.current.balances[1]?.usdValue).toBe(15);
  });

  it("reads nothing and holds nothing for a wallet whose every holding is priced", async () => {
    const positions = servePositions("15");
    const { result } = renderHook(() => useWalletValuedBalances("cwlt_one", [usdc]), {
      wrapper: FreshSWRCache,
    });
    expect(result.current.valuing).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(positions).not.toHaveBeenCalled();
  });

  it("stops holding when the read fails, leaving the receipt token out", async () => {
    vi.spyOn(earnDashboardClient, "positions").mockRejectedValueOnce(new Error("Earn is down"));
    const { result } = renderHook(() => useWalletValuedBalances("cwlt_one", [usdc, shares("15")]), {
      wrapper: FreshSWRCache,
    });
    expect(result.current.valuing).toBe(true);
    await waitFor(() => expect(result.current.valuing).toBe(false));
    expect(result.current.balances[1]?.usdValue).toBeUndefined();
  });

  it("values a wallet's receipt tokens at another wallet's quote when it holds no deposit token", async () => {
    servePositions("15");
    const { result } = renderHook(
      () => useWalletValuedBalances("cwlt_one", [shares("15")], new Map([["UsdcMint", 0.999]])),
      { wrapper: FreshSWRCache }
    );
    await waitFor(() => expect(result.current.valuing).toBe(false));
    expect(result.current.balances[0]?.usdValue).toBeCloseTo(14.985);
  });

  it("reads the project once for wallets asked for together, on the way in and on the way back", async () => {
    const inOtherWallet = { id: "position_two", source: { walletId: "cwlt_two" } };
    const bothWallets = {
      positions: [
        position("ShareMint", "15"),
        { ...position("ShareMint", "8"), ...inOtherWallet },
        { ...position("OtherShareMint", "4"), ...inOtherWallet, id: "position_three" },
      ],
      hasMore: false,
      nextCursor: null,
      coverage: "sdp_tracked_positions" as const,
    };
    const positions = vi
      .spyOn(earnDashboardClient, "positions")
      .mockImplementation(async (query) => ({
        ...bothWallets,
        positions: bothWallets.positions.filter(({ source }) =>
          [undefined, source.walletId].includes(query?.walletId)
        ),
      }));
    const cache = new Map();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache, dedupingInterval: 0 }}>
        {children}
      </SWRConfig>
    );
    const openWallets = () =>
      renderHook(
        () => [
          useWalletValuedBalances("cwlt_one", [usdc, shares("15")]),
          useWalletValuedBalances("cwlt_two", [usdc, shares("8")]),
        ],
        { wrapper }
      );
    const page = openWallets();
    await waitFor(() =>
      expect(page.result.current.map(({ balances }) => balances[1]?.usdValue)).toEqual([15, 8])
    );
    expect(positions.mock.calls).toEqual([[{ sourceType: "wallet", limit: 100 }]]);

    page.unmount();
    openWallets();
    await waitFor(() => expect(positions).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(positions.mock.calls.slice(1)).toEqual([[{ sourceType: "wallet", limit: 100 }]]);
  });

  it("reads each wallet's own positions once the project holds more than a shared read takes", async () => {
    workspace.projectId = "prj_oversized";
    const page = Array.from({ length: 100 }, () => ({
      ...position("OtherShareMint", "1"),
      source: { walletId: "cwlt_other" },
    }));
    let cursor = 0;
    const positions = vi
      .spyOn(earnDashboardClient, "positions")
      .mockImplementation(async (query) => ({
        ...(query?.walletId === undefined
          ? { positions: page, hasMore: true, nextCursor: `cursor-${++cursor}` }
          : {
              positions: [{ ...position("ShareMint", "15"), source: { walletId: query.walletId } }],
              hasMore: false,
              nextCursor: null,
            }),
        coverage: "sdp_tracked_positions",
      }));
    const openWallets = async () => {
      const wallets = renderHook(
        () => [
          useWalletValuedBalances("cwlt_one", [usdc, shares("15")]),
          useWalletValuedBalances("cwlt_two", [usdc, shares("15")]),
        ],
        { wrapper: FreshSWRCache }
      );
      await waitFor(() =>
        expect(wallets.result.current.map(({ balances }) => balances[1]?.usdValue)).toEqual([
          15, 15,
        ])
      );
      wallets.unmount();
    };
    const own = ["cwlt_one", "cwlt_two"].map((walletId) => [{ walletId, limit: 100 }]);
    await openWallets();
    expect(positions).toHaveBeenCalledTimes(22);
    expect(positions.mock.calls.slice(20)).toEqual(own);

    // The page remembers, so it never pages through that project again.
    await openWallets();
    expect(positions.mock.calls.slice(22)).toEqual(own);
  });

  describe("a new set of receipt tokens, under the dashboard's SWR config", () => {
    const otherShares: CustodyWalletTokenBalance = {
      token: "Other",
      mint: "OtherShareMint",
      amount: "8000000",
      uiAmount: "8",
      decimals: 6,
    };
    const bothPositions = {
      positions: [position("ShareMint", "15"), position("OtherShareMint", "8")],
      hasMore: false,
      nextCursor: null,
      coverage: "sdp_tracked_positions" as const,
    };

    /** Serves the first read now and holds the second until the returned release is called. */
    function deferSecondRead() {
      let release: () => void = () => undefined;
      const second = new Promise<typeof bothPositions>((resolve) => {
        release = () => resolve(bothPositions);
      });
      servePositions("15").mockReturnValueOnce(second);
      return () => act(release);
    }

    it("holds the project's total until the new mints are valued", async () => {
      const release = deferSecondRead();
      const { result, rerender } = renderHook(
        ({ balances }) => useProjectValuedBalances(balances, WALLETS),
        { wrapper: DashboardSWR, initialProps: { balances: [usdc, shares("15")] } }
      );
      await waitFor(() => expect(result.current.valuing).toBe(false));

      rerender({ balances: [usdc, shares("15"), otherShares] });
      expect(result.current.valuing).toBe(true);
      await release();
      await waitFor(() => expect(result.current.valuing).toBe(false));
      expect(result.current.balances[2]?.usdValue).toBe(8);
    });

    it("holds a wallet's total until its new mint is valued", async () => {
      const release = deferSecondRead();
      const { result, rerender } = renderHook(
        ({ balances }) => useWalletValuedBalances("cwlt_one", balances),
        { wrapper: DashboardSWR, initialProps: { balances: [usdc, shares("15")] } }
      );
      await waitFor(() => expect(result.current.valuing).toBe(false));

      rerender({ balances: [usdc, shares("15"), otherShares] });
      await waitFor(() => expect(result.current.valuing).toBe(true));
      await release();
      await waitFor(() => expect(result.current.valuing).toBe(false));
      expect(result.current.balances[2]?.usdValue).toBe(8);
    });
  });

  it("holds a wallet's total while a top-up's new share count is valued", async () => {
    let release: () => void = () => undefined;
    const second = new Promise<Awaited<ReturnType<typeof earnDashboardClient.positions>>>(
      (resolve) => {
        release = () =>
          resolve({
            positions: [position("ShareMint", "20")],
            hasMore: false,
            nextCursor: null,
            coverage: "sdp_tracked_positions",
          });
      }
    );
    servePositions("15").mockReturnValueOnce(second);
    const frames: { balances: CustodyWalletTokenBalance[]; valuing: boolean }[] = [];
    const { result, rerender } = renderHook(
      ({ balances }) => {
        const valued = useWalletValuedBalances("cwlt_one", balances);
        frames.push(valued);
        return valued;
      },
      { wrapper: DashboardSWR, initialProps: { balances: [usdc, shares("15")] } }
    );
    await waitFor(() => expect(result.current.valuing).toBe(false));
    const shownBefore = frames.length;

    rerender({ balances: [usdc, shares("20")] });
    // No render shows the total without the receipt, not even the one before the read starts.
    expect(
      frames.slice(shownBefore).filter((frame) => !frame.valuing && !frame.balances[1]?.usdValue)
    ).toEqual([]);
    expect(result.current.valuing).toBe(true);
    await act(async () => release());
    await waitFor(() => expect(result.current.valuing).toBe(false));
    expect(result.current.balances[1]?.usdValue).toBe(20);
  });

  it("reads the wallet's positions again when a new unpriced token appears", async () => {
    const positions = servePositions("15", "15");
    const { result, rerender } = renderHook(
      ({ balances }) => useWalletValuedBalances("cwlt_one", balances),
      { wrapper: FreshSWRCache, initialProps: { balances: [usdc, shares("15")] } }
    );
    await waitFor(() => expect(result.current.valuing).toBe(false));
    rerender({
      balances: [
        usdc,
        shares("15"),
        { token: "Other", mint: "OtherShareMint", amount: "3", uiAmount: "3", decimals: 6 },
      ],
    });
    await waitFor(() => expect(positions).toHaveBeenCalledTimes(2));
  });
});

describe("useEarnReceiptDepositMints", () => {
  it("shares one discovery read with the receipt-token names", async () => {
    const discovery = vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [
        testEarnStrategy({
          name: "Steakhouse USDC",
          shareMint: "ShareMint",
          depositMints: ["UsdcMint"],
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 100,
    });
    const { result } = renderHook(
      () => ({ mints: useEarnReceiptDepositMints(), names: useEarnReceiptTokens() }),
      { wrapper: FreshSWRCache }
    );
    await waitFor(() => expect(result.current.mints.get("ShareMint")).toBe("UsdcMint"));
    expect(result.current.names.get("ShareMint")).toBe("Steakhouse USDC");
    expect(discovery).toHaveBeenCalledOnce();
  });

  it("keeps the strategies already read when a mark mounts later", async () => {
    vi.useFakeTimers();
    try {
      const discovery = vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
        strategies: [testEarnStrategy({ shareMint: "ShareMint", depositMints: ["UsdcMint"] })],
        total: 1,
        page: 1,
        pageSize: 100,
      });
      const cache = new Map();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
      );
      renderHook(() => useEarnReceiptDepositMints(), { wrapper }).unmount();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      const { result } = renderHook(() => useEarnReceiptDepositMints(), { wrapper });
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(result.current.get("ShareMint")).toBe("UsdcMint");
      expect(discovery).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the holdings shelf's refresh on schedule when the receipt marks mount first", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const calledAt: number[] = [];
      const discovery = vi.spyOn(earnDashboardClient, "discovery").mockImplementation(async () => {
        calledAt.push(Date.now());
        return {
          strategies: [testEarnStrategy({ shareMint: "ShareMint" })],
          total: 1,
          page: 1,
          pageSize: 100,
        };
      });
      // One cache across both renders, as the dashboard keeps one per project.
      const cache = new Map();
      const dashboardCache = ({ children }: { children: ReactNode }) => (
        <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
      );
      // A receipt-token mark reads the shelf first; a second later the holdings view mounts too.
      renderHook(() => useEarnReceiptDepositMints(), { wrapper: dashboardCache });
      await waitFor(() => expect(discovery).toHaveBeenCalledOnce());
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      const shelfMountedAt = Date.now();
      renderHook(() => useEarnStrategies({ refreshIntervalMs: HOLDINGS_SHELF_REFRESH_MS }), {
        wrapper: dashboardCache,
      });
      await act(() => vi.advanceTimersByTimeAsync(HOLDINGS_SHELF_REFRESH_MS));
      // The shelf's poll read the catalogue again one refresh after it mounted.
      await waitFor(() =>
        expect(calledAt.some((at) => at >= shelfMountedAt + HOLDINGS_SHELF_REFRESH_MS)).toBe(true)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the receipt tokens when Earn turns off while the view stays mounted", async () => {
    vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [testEarnStrategy({ shareMint: "ShareMint", depositMints: ["UsdcMint"] })],
      total: 1,
      page: 1,
      pageSize: 100,
    });
    const { result, rerender } = renderHook(
      () => ({ mints: useEarnReceiptDepositMints(), names: useEarnReceiptTokens() }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>
            {children}
          </SWRConfig>
        ),
      }
    );
    await waitFor(() => expect(result.current.mints.get("ShareMint")).toBe("UsdcMint"));
    workspace.earn = false;
    rerender();
    expect(result.current.mints.size).toBe(0);
    expect(result.current.names.size).toBe(0);
  });
});
