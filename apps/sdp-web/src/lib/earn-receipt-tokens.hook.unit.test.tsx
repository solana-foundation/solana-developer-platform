// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { FreshSWRCache } from "@/test/swr";
import { useProjectEarnHoldings, useWalletEarnHoldings } from "./earn-receipt-tokens";

vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "prj_one" }) }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ flags: { markets: true, earn: true } }),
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
});
