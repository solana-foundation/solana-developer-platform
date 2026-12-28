// @vitest-environment jsdom
import type { EarnVaultPosition } from "@sdp/types/earn";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import {
  testCustomersSummary,
  testCustomersSummaryPage,
  testEarnCustomersPage,
} from "@/test/earn-customers";
import {
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
  testWithdrawalBeingCancelled,
} from "@/test/earn-operations";
import { startFakeClock } from "@/test/fake-clock";
import {
  useEarnCustomers,
  useEarnCustomerTotals,
  useEarnVaultPositions,
  useEarnWalletPositionSummary,
} from "./earn-data";
import { earnVaultHoldingValue } from "./earn-vault-holding";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const position: EarnVaultPosition = {
  id: "position",
  provider: "kamino",
  providerReference: "vault",
  custodyWalletId: "wallet",
  tokenMint: "mint",
  shareMint: "shares",
  label: "Vault",
  createdAt: "2026-10-01T00:00:00Z",
  closedAt: null,
  tokenValue: "10",
  shares: "10",
  feeSponsored: false,
};

function wrapper({ children }: { children: ReactNode }) {
  return (
    <SWRConfig
      value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}
    >
      {children}
    </SWRConfig>
  );
}

const summary = {
  costBasisCoverage: "complete",
  unknownCostBasisPositionCount: 0,
  walletCount: 1,
  positionCount: 1,
  unavailablePositionCount: 0,
  totalsByStrategy: [],
  totalsByToken: [],
};

/**
 * Each request stays open until the test answers it, holding `position` unless the answer names
 * other holdings; a summary read gets `summary`.
 */
function stubPositionReads() {
  const requests: {
    url: string;
    answer: (status?: number, holdings?: readonly EarnVaultPosition[]) => void;
  }[] = [];
  const fetchMock = vi.fn(
    (input: RequestInfo | URL) =>
      new Promise<Response>((resolve) => {
        const url = String(input);
        const query = new URL(url, "https://sdp.test").searchParams;
        const ids = query.get("afterMovementIds")?.split(",") ?? [];
        requests.push({
          url,
          answer: (status = 200, holdings = [position]) => {
            const page = {
              positions: holdings.map((holding) => ({
                ...holding,
                source: { walletId: holding.custodyWalletId },
                costBasisKnown: true,
              })),
              hasMore: false,
              nextCursor: null,
              ...(query.get("includeSummary") === "true" && { summary }),
            };
            // A read naming movements answers with the context that proves them.
            const data =
              ids.length > 0
                ? { ...page, balanceReadContext: { afterMovementIds: ids, minimumSlot: 101 } }
                : page;
            resolve(
              status === 200
                ? Response.json({ data })
                : Response.json({ error: { message: "Provider unavailable" } }, { status })
            );
          },
        });
      })
  );
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, requests };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shared vault position reads", () => {
  const empty = { ...position, id: "position-1", tokenValue: "0", shares: "0" };
  it.each([
    ["shares", testUnpaidWithdrawal(), { ...empty, tokenValue: "100", shares: "95" }],
    [
      "wYLDS",
      testPendingWithdrawal(),
      {
        ...empty,
        parIntermediate: {
          mint: "wylds",
          amount: "100",
          withdrawableAmount: "100",
          tokenValue: "100",
        },
      },
    ],
  ] as const)(
    "never double counts returned %s while cancellation settles",
    async (_, withdrawal, returned) => {
      const { requests } = stubPositionReads();
      const cancelling = testWithdrawalBeingCancelled(withdrawal, { status: "settling" });
      const { result, rerender } = renderHook((feed) => useEarnVaultPositions(feed), {
        wrapper,
        initialProps: [...cancelling],
      });
      const value = () => earnVaultHoldingValue(result.current.positions?.[0] ?? {});
      const refresh = async (index: number) => {
        await act(async () => {
          const updated = result.current.refresh();
          requests[index]?.answer(200, [returned, position]);
          await updated;
        });
      };
      await waitFor(() => expect(requests).toHaveLength(1));
      await act(async () => requests[0]?.answer(200, [returned, position]));
      expect(result.current.positions).toHaveLength(2);
      expect(value()).toBeUndefined();
      expect(earnVaultHoldingValue(result.current.positions?.[1] ?? {})).toBe("10");
      await refresh(1);
      expect(value()).toBeUndefined();
      expect(result.current.reads.at(-1)?.summary).toBeUndefined();
      rerender([]);
      await refresh(2);
      expect(value()).toBe("100");
    }
  );

  it.each([
    ["Veda", testUnpaidWithdrawal(), { ...empty, tokenValue: "100", shares: "95" }],
    [
      "Hastra",
      testPendingWithdrawal(),
      {
        ...empty,
        parIntermediate: {
          mint: "wylds",
          amount: "100",
          withdrawableAmount: "100",
          tokenValue: "100",
        },
      },
    ],
  ] as const)(
    "discards a %s wallet read that overlaps cancellation",
    async (_, withdrawal, returned) => {
      const { requests } = stubPositionReads();
      const { result, rerender } = renderHook((feed) => useEarnVaultPositions(feed), {
        wrapper,
        initialProps: [withdrawal],
      });
      const value = () => earnVaultHoldingValue(result.current.positions?.[0] ?? {});
      await waitFor(() => expect(requests).toHaveLength(1));
      await act(async () => requests[0]?.answer(200, [empty]));
      expect(value()).toBe("100");
      const refresh = result.current.refresh();
      rerender(testWithdrawalBeingCancelled(withdrawal, { status: "settling" }));
      await act(async () => {
        requests[1]?.answer(200, [returned]);
        await refresh;
      });
      expect(value()).toBe("100");
      await waitFor(() => expect(requests).toHaveLength(3));
      await act(async () => requests[2]?.answer(200, [returned]));
      expect(value()).toBe("100");
      expect(result.current.positions?.[0]?.shares).toBe("0");
      rerender([]);
      await act(async () => {
        const updated = result.current.refresh();
        requests[3]?.answer(200, [returned]);
        await updated;
      });
      expect(value()).toBe("100");
    }
  );

  it("keeps a failed feed refresh from establishing a doubled baseline", async () => {
    const { requests } = stubPositionReads();
    const withdrawal = testUnpaidWithdrawal();
    const feed = [withdrawal];
    const { result, rerender } = renderHook(
      (unavailable) => useEarnVaultPositions(feed, unavailable),
      { wrapper, initialProps: false }
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () => requests[0]?.answer(200, [empty]));
    rerender(true);
    await act(async () => {
      const updated = result.current.refresh();
      requests[1]?.answer(200, [{ ...empty, tokenValue: "100", shares: "95" }]);
      await updated;
    });
    expect(earnVaultHoldingValue(result.current.positions?.[0] ?? {})).toBe("100");
    expect(result.current.reads.at(-1)?.summary).toBeUndefined();
    rerender(false);
    await waitFor(() => expect(requests).toHaveLength(3));
    await act(async () => requests[2]?.answer(200, [empty]));
    expect(result.current.reads.at(-1)?.summary).toEqual(summary);
  });

  it.each(["wallet", "feed"])(
    "rereads an overlapping withdrawal when the %s answers first",
    async (first) => {
      const { requests } = stubPositionReads();
      const feed = [testUnpaidWithdrawal()];
      const { result, rerender } = renderHook(
        (loaded) => useEarnVaultPositions(loaded ? feed : undefined),
        { wrapper, initialProps: false }
      );
      await waitFor(() => expect(requests).toHaveLength(1));
      if (first === "feed") rerender(true);
      await act(async () =>
        requests[0]?.answer(200, [{ ...empty, tokenValue: "100", shares: "95" }, position])
      );
      if (first === "wallet") rerender(true);
      const value = () => earnVaultHoldingValue(result.current.positions?.[0] ?? {});
      expect(value()).toBeUndefined();
      expect(result.current.reads.at(-1)?.summary).toBeUndefined();
      expect(earnVaultHoldingValue(result.current.positions?.[1] ?? {})).toBe("10");

      await waitFor(() => expect(requests).toHaveLength(2));
      await act(async () => requests[1]?.answer(200, [empty, position]));
      expect(value()).toBe("100");
      expect(result.current.reads.at(-1)?.summary).toEqual(summary);
      expect(requests).toHaveLength(2);
    }
  );

  it("withholds the total when the cancellation feed arrives after the wallet", async () => {
    const { requests } = stubPositionReads();
    const cancelling = testWithdrawalBeingCancelled(testPendingWithdrawal(), {
      status: "settling",
    });
    const { result, rerender } = renderHook(
      (loaded) => useEarnVaultPositions(loaded ? cancelling : undefined),
      {
        wrapper,
        initialProps: false,
      }
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () =>
      requests[0]?.answer(200, [{ ...empty, tokenValue: "100", shares: "95" }])
    );
    expect(result.current.positions).toHaveLength(1);
    rerender(true);
    expect(earnVaultHoldingValue(result.current.positions?.[0] ?? {})).toBeUndefined();
    expect(result.current.reads.at(-1)?.summary).toBeUndefined();
  });

  it("keeps a trusted pre-cancellation balance when the wallet updates before the feed", async () => {
    const { requests } = stubPositionReads();
    const withdrawal = testUnpaidWithdrawal();
    const { result, rerender } = renderHook((feed) => useEarnVaultPositions(feed), {
      wrapper,
      initialProps: [withdrawal],
    });
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () => requests[0]?.answer(200, [empty]));
    const value = () => earnVaultHoldingValue(result.current.positions?.[0] ?? {});
    expect(value()).toBe("100");
    rerender(testWithdrawalBeingCancelled(withdrawal, { status: "settling" }));
    await act(async () => {
      const updated = result.current.refresh();
      requests[1]?.answer(200, [{ ...empty, tokenValue: "100", shares: "95" }]);
      await updated;
    });
    expect(value()).toBe("100");
    expect(result.current.positions?.[0]?.shares).toBe("0");
    expect(result.current.reads.at(-1)?.summary).toBeUndefined();
  });

  it("joins the poll and identical refreshes onto one in-flight read", async () => {
    const { fetchMock, requests } = stubPositionReads();
    const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = result.current.refresh();
      second = result.current.refresh();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => requests[0]?.answer());
    const [firstRead, secondRead] = await Promise.all([first, second]);
    expect(firstRead).toBe(secondRead);
    expect(result.current.positions).toMatchObject([position]);
  });

  it("never lets a floored refresh join an unfloored read", async () => {
    const { fetchMock, requests } = stubPositionReads();
    const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    let floored: Promise<unknown> = Promise.resolve();
    act(() => {
      floored = result.current.refresh(["movement"]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requests[1]?.url).toContain("afterMovementIds=movement");
    let repeat: Promise<unknown> = Promise.resolve();
    act(() => {
      repeat = result.current.refresh(["movement"]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      requests[0]?.answer();
      requests[1]?.answer();
    });
    await expect(floored).resolves.toMatchObject({ afterMovementIds: ["movement"] });
    await expect(repeat).resolves.toBe(await floored);
  });

  it("starts a fresh read once the shared one settles", async () => {
    const { fetchMock, requests } = stubPositionReads();
    const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => requests[0]?.answer());
    let next: Promise<unknown> = Promise.resolve();
    act(() => {
      next = result.current.refresh();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => requests[1]?.answer());
    await expect(next).resolves.toMatchObject({ positions: [position] });
  });

  it("rejects every joiner of a failed read and does not reuse it", async () => {
    const { fetchMock, requests } = stubPositionReads();
    const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    let joined: Promise<unknown> = Promise.resolve();
    act(() => {
      joined = result.current.refresh();
    });
    const settled = joined.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : "rejected")
    );
    await act(async () => requests[0]?.answer(503));
    await expect(settled).resolves.toBe("Provider unavailable");
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    act(() => {
      void result.current.refresh().catch(() => undefined);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => requests[1]?.answer());
  });
});

function corePosition(id: string, value: string, movementId: string, slot: number) {
  return {
    ...position,
    id,
    shares: value,
    tokenValue: value,
    source: { walletId: "wallet" },
    costBasisKnown: true,
    costBasis: null,
    earned: null,
    balanceReadContext: {
      afterMovementIds: [movementId],
      minimumSlot: slot,
      minimumSlotMovementId: movementId,
    },
  };
}

it("refreshes only the affected position and retains unrelated holdings", async () => {
  const { requests, fetchMock } = stubPositionReads();
  const detail = vi
    .spyOn(earnDashboardClient, "position")
    .mockResolvedValue(corePosition("new-position", "20", "deposit", 110));
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  await act(async () => {
    await result.current.refresh(["deposit"], new Map([["deposit", "new-position"]]));
  });
  expect(detail).toHaveBeenCalledExactlyOnceWith("new-position", { afterMovementIds: "deposit" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(result.current.positions?.map(({ id, tokenValue }) => [id, tokenValue])).toEqual([
    ["position", "10"],
    ["new-position", "20"],
  ]);
});

it("keeps each position's payout suggestion through a targeted refresh", async () => {
  const { requests } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position").mockResolvedValue({
    ...corePosition("position", "20", "withdrawal", 110),
    suggestedPayoutMint: "USDT_MINT",
  });
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () =>
    requests[0]?.answer(200, [
      { ...position, suggestedPayoutMint: "USDT_MINT" },
      { ...position, id: "other", suggestedPayoutMint: null },
    ])
  );
  expect(requests[0]?.url).toContain("includePayoutSuggestions=true");
  await act(async () => {
    await result.current.refresh(["withdrawal"], new Map([["withdrawal", "position"]]));
  });
  // The detail read that replaces the refreshed position carries its suggestion, and the
  // position left alone keeps the one the list read gave it.
  expect(
    result.current.positions?.map(({ id, suggestedPayoutMint }) => [id, suggestedPayoutMint])
  ).toEqual([
    ["position", "USDT_MINT"],
    ["other", null],
  ]);
});

it("carries the last certified summary through targeted reads to the next full read", async () => {
  const { requests, fetchMock } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position")
    .mockResolvedValueOnce(corePosition("new-position", "20", "deposit", 110))
    .mockResolvedValueOnce(corePosition("position", "15", "top-up", 112));
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  expect(result.current.reads.at(-1)?.summary).toEqual(summary);
  expect(result.current.reads.at(-1)?.lastCertifiedSummary).toBeUndefined();
  // A targeted read cannot certify the portfolio: it withholds the summary and carries the last
  // certified one, through as many targeted reads as land, without a read of its own.
  for (const [movementId, positionId] of [
    ["deposit", "new-position"],
    ["top-up", "position"],
  ]) {
    await act(async () => {
      await result.current.refresh([movementId], new Map([[movementId, positionId]]));
    });
    expect(result.current.reads.at(-1)?.summary).toBeUndefined();
    expect(result.current.reads.at(-1)?.lastCertifiedSummary).toEqual(summary);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
  let full: Promise<unknown> | undefined;
  act(() => {
    full = result.current.refresh();
  });
  await act(async () => {
    requests[1]?.answer();
    await full;
  });
  expect(result.current.reads.at(-1)?.summary).toEqual(summary);
  expect(result.current.reads.at(-1)?.lastCertifiedSummary).toBeUndefined();
});

function dashboardWrapper({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>{children}</SWRConfig>
  );
}

describe("customers polls", () => {
  it.each([
    { method: "customers", useRead: () => useEarnCustomers({ view: "active", limit: 25 }) },
    { method: "positions", useRead: () => useEarnWalletPositionSummary() },
    { method: "customerTotals", useRead: () => useEarnCustomerTotals({}) },
  ] as const)(
    "reads $method again after 3 s, inside the dashboard's dedupe window",
    async ({ method, useRead }) => {
      startFakeClock();
      vi.spyOn(earnDashboardClient, "customers").mockResolvedValue(testEarnCustomersPage([]));
      vi.spyOn(earnDashboardClient, "positions").mockResolvedValue(
        testCustomersSummaryPage(testCustomersSummary([]))
      );
      const none = { actual: "0", quoted: "0" };
      vi.spyOn(earnDashboardClient, "customerTotals").mockResolvedValue({
        totalsByToken: [],
        networkFees: { wallet: none, partner: none, sponsored: none },
        coverage: {
          unknownAmountCount: 0,
          quotedFeeCount: 0,
          unknownFeeCount: 0,
          undatedFeeCount: 0,
        },
      });
      renderHook<unknown, void>(useRead, { wrapper: dashboardWrapper });
      await waitFor(() => expect(earnDashboardClient[method]).toHaveBeenCalledOnce());

      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(earnDashboardClient[method]).toHaveBeenCalledTimes(2);
    }
  );

  it("recovers after three failed reads in a row, without a focus event", async () => {
    startFakeClock();
    const page = testEarnCustomersPage([]);
    const failure = new Error("read failed");
    vi.spyOn(earnDashboardClient, "customers")
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(page);
    const { result } = renderHook(() => useEarnCustomers({ view: "active", limit: 25 }), {
      wrapper: dashboardWrapper,
    });

    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(result.current.customers).toEqual(page);
  });
});

function completedDeposit(ageMs: number, positionId = position.id) {
  return testEarnOperation({
    updatedAt: new Date(Date.now() - ageMs).toISOString(),
    resourceRef: { kind: "earn.movement", id: "deposit" },
    result: {
      positionId,
      source: { walletId: position.custodyWalletId },
      signature: "signature",
      settledAmount: { mint: position.tokenMint, value: "10" },
      settlementOutcome: "delivered",
    },
  });
}

const awaitingEarnings = { ...position, costBasis: "10", earned: null };

it("times the shared poll for withheld earnings, then resumes the normal cadence", async () => {
  vi.useFakeTimers();
  const { requests } = stubPositionReads();
  const operations = [
    completedDeposit(1_000, "other"),
    { ...completedDeposit(2_000), updatedAt: "invalid" },
    completedDeposit(7_000),
  ];
  const { result } = renderHook(() => useEarnVaultPositions(operations), {
    wrapper: dashboardWrapper,
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(async () => requests[0]?.answer(200, [awaitingEarnings]));

  // The old schedule read at 22 and 37 seconds after settlement. Use the
  // same two requests at 19 and 31 seconds, past the 30-second hold.
  for (const index of [1, 2]) {
    await act(() => vi.advanceTimersByTimeAsync(11_999));
    expect(requests).toHaveLength(index);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(requests).toHaveLength(index + 1);
    const reading = index === 1 ? awaitingEarnings : { ...awaitingEarnings, earned: "0" };
    await act(async () => requests[index]?.answer(200, [reading]));
  }
  expect(result.current.positions?.[0]?.earned).toBe("0");
  await act(() => vi.advanceTimersByTimeAsync(14_999));
  expect(requests).toHaveLength(3);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(requests).toHaveLength(4);
});

it("keeps the existing poll when a settlement reaches the feed late", async () => {
  vi.useFakeTimers();
  const { requests } = stubPositionReads();
  const deposit = completedDeposit(17_000);
  const { rerender } = renderHook(
    (loaded) => useEarnVaultPositions(loaded ? [deposit] : undefined),
    {
      wrapper: dashboardWrapper,
      initialProps: false,
    }
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(async () => requests[0]?.answer(200, [awaitingEarnings]));
  await act(() => vi.advanceTimersByTimeAsync(8_000));
  rerender(true);
  await act(() => vi.advanceTimersByTimeAsync(7_000));
  expect(requests).toHaveLength(2);
});

it("keeps the normal poll when the principal or live value is unknown", async () => {
  vi.useFakeTimers();
  const { requests } = stubPositionReads();
  const deposit = completedDeposit(7_000);
  renderHook(() => useEarnVaultPositions([deposit]), { wrapper: dashboardWrapper });
  await act(() => vi.advanceTimersByTimeAsync(0));
  const unsettled = { ...awaitingEarnings, costBasis: null };
  await act(async () => requests[0]?.answer(200, [unsettled]));
  await act(() => vi.advanceTimersByTimeAsync(14_999));
  expect(requests).toHaveLength(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  await act(async () => requests[1]?.answer(200, [{ ...awaitingEarnings, tokenValue: undefined }]));
  await act(() => vi.advanceTimersByTimeAsync(14_999));
  expect(requests).toHaveLength(2);
});

it("polls on the live cadence once a targeted read brings a project's first position", async () => {
  vi.useFakeTimers();
  const { requests } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position").mockResolvedValue(
    corePosition("new-position", "20", "deposit", 110)
  );
  const { result } = renderHook(() => useEarnVaultPositions(), {
    wrapper: dashboardWrapper,
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(async () => requests[0]?.answer(200, []));
  expect(result.current.positions).toEqual([]);
  await act(async () => {
    await result.current.refresh(["deposit"], new Map([["deposit", "new-position"]]));
  });
  // An empty project idles at two minutes. Its first position brings the full read, and with it
  // the summary the targeted read withheld, within the live 15 s.
  await act(() => vi.advanceTimersByTimeAsync(14_999));
  expect(requests).toHaveLength(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]?.answer(200, [{ ...position, id: "new-position" }]));
  expect(result.current.reads.at(-1)?.summary).toEqual(summary);
});

it("retains a new deposit when an older collection request finishes last", async () => {
  const { requests } = stubPositionReads();
  const detail = vi
    .spyOn(earnDashboardClient, "position")
    .mockResolvedValue(corePosition("new-position", "20", "deposit", 110));
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  let full: Promise<unknown> | undefined;
  act(() => {
    full = result.current.refresh();
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => {
    await result.current.refresh(["deposit"], new Map([["deposit", "new-position"]]));
  });
  await act(async () => {
    requests[1]?.answer();
    await full;
  });
  expect(result.current.positions?.find(({ id }) => id === "new-position")?.tokenValue).toBe("20");
  expect(detail).toHaveBeenCalledTimes(1);
  // The older read cannot certify the deposit either, so it carries the last certified summary.
  expect(result.current.reads.at(-1)?.summary).toBeUndefined();
  expect(result.current.reads.at(-1)?.lastCertifiedSummary).toEqual(summary);
});

it("preserves concurrent positions and the stronger slot when same-position responses reverse", async () => {
  const { requests } = stubPositionReads();
  type Detail = Awaited<ReturnType<typeof earnDashboardClient.position>>;
  const pending: { ids: string | undefined; resolve: (position: Detail) => void }[] = [];
  vi.spyOn(earnDashboardClient, "position").mockImplementation(
    (_id, query) =>
      new Promise<Detail>((resolve) => {
        pending.push({ ids: query?.afterMovementIds, resolve });
      })
  );
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  let older: Promise<unknown> | undefined;
  let newer: Promise<unknown> | undefined;
  act(() => {
    older = result.current.refresh(["old"], new Map([["old", "position"]]));
    newer = result.current.refresh(["new"], new Map([["new", "position"]]));
  });
  await act(async () => {
    pending[1]?.resolve({
      ...corePosition("position", "30", "new", 120),
      balanceReadContext: {
        afterMovementIds: ["old", "new"],
        minimumSlot: 120,
        minimumSlotMovementId: "new",
      },
    });
    await newer;
  });
  await act(async () => {
    pending[0]?.resolve(corePosition("position", "20", "old", 110));
    await older;
  });
  expect(result.current.positions?.[0]?.tokenValue).toBe("30");
  await expect(older).resolves.toMatchObject({ minimumSlot: 120 });
});

it("withholds targeted balances when the response lacks movement freshness", async () => {
  const { requests } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position").mockResolvedValue({
    ...corePosition("position", "20", "different", 110),
  });
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  await act(async () => {
    await expect(
      result.current.refresh(["deposit"], new Map([["deposit", "position"]]))
    ).rejects.toThrow("confirmation freshness");
  });
  expect(result.current.positions?.[0]?.tokenValue).toBe("10");
});

it("removes a verified closed position without resurrecting it from an older collection", async () => {
  const { requests } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position").mockResolvedValue({
    ...corePosition("position", "0", "exit", 115),
    closedAt: "2026-11-24T00:00:00Z",
  });
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  let old: Promise<unknown> | undefined;
  act(() => {
    old = result.current.refresh();
  });
  await act(async () => {
    const read = await result.current.refresh(["exit"], new Map([["exit", "position"]]));
    expect(read).toMatchObject({ positions: [], minimumSlot: 115, afterMovementIds: ["exit"] });
  });
  await act(async () => {
    requests[1]?.answer();
    await old;
  });
  expect(result.current.positions).toEqual([]);
});

it("does not pair fresh cash with a position whose provider hydration is unavailable", async () => {
  const { requests } = stubPositionReads();
  vi.spyOn(earnDashboardClient, "position").mockResolvedValue({
    ...corePosition("position", "20", "deposit", 110),
    shares: undefined,
    tokenValue: undefined,
  });
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  await act(async () => {
    await expect(
      result.current.refresh(["deposit"], new Map([["deposit", "position"]]))
    ).rejects.toThrow("Position balance is unavailable");
  });
  expect(result.current.positions?.[0]?.tokenValue).toBe("10");
});

it("retains one strongest movement proof per position after many completed operations", async () => {
  const { requests } = stubPositionReads();
  const detail = vi
    .spyOn(earnDashboardClient, "position")
    .mockImplementation(async (_id, query) => {
      const ids = query?.afterMovementIds?.split(",") ?? [];
      const strongest = ids.at(-1);
      if (!strongest) throw new Error("Expected proof IDs");
      return {
        ...corePosition("position", "20", strongest, 110),
        balanceReadContext: {
          afterMovementIds: ids,
          minimumSlot: 110,
          minimumSlotMovementId: strongest,
        },
      };
    });
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  for (let i = 0; i < 120; i += 1) {
    await act(async () => {
      await result.current.refresh([`movement-${i}`], new Map([[`movement-${i}`, "position"]]));
    });
  }
  expect(
    detail.mock.calls.every(([, query]) => (query?.afterMovementIds?.split(",").length ?? 0) <= 2)
  ).toBe(true);
  let full: Promise<unknown> | undefined;
  act(() => {
    full = result.current.refresh();
  });
  expect(requests).toHaveLength(2);
  expect(
    new URL(requests[1]?.url ?? "", "https://sdp.test").searchParams.get("afterMovementIds")
  ).toBe("movement-119");
  await act(async () => {
    requests[1]?.answer();
    await full;
  });
});

it("stops starting position groups and proof batches after either reader fails", async () => {
  const { requests } = stubPositionReads();
  type Detail = Awaited<ReturnType<typeof earnDashboardClient.position>>;
  let finishSibling: (position: Detail) => void = () => {};
  const sibling = new Promise<Detail>((resolve) => {
    finishSibling = resolve;
  });
  const detail = vi
    .spyOn(earnDashboardClient, "position")
    .mockRejectedValueOnce(new Error("Provider unavailable"))
    .mockReturnValueOnce(sibling)
    .mockResolvedValue(corePosition("unexpected", "20", "unexpected", 110));
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer());
  const siblingIds = Array.from({ length: 101 }, (_, index) => `sibling-${index}`);
  const ids = ["failed", ...siblingIds, "third", "fourth"];
  const positions = new Map([
    ["failed", "failed-position"],
    ...siblingIds.map((id) => [id, "slow-position"] as const),
    ["third", "third-position"],
    ["fourth", "fourth-position"],
  ]);
  await act(async () => {
    await expect(result.current.refresh(ids, positions)).rejects.toThrow("Provider unavailable");
  });
  expect(detail.mock.calls.map(([id]) => id)).toEqual(["failed-position", "slow-position"]);
  await act(async () => {
    finishSibling({
      ...corePosition("slow-position", "20", "sibling-99", 110),
      balanceReadContext: {
        afterMovementIds: siblingIds.slice(0, 100),
        minimumSlot: 110,
        minimumSlotMovementId: "sibling-99",
      },
    });
    await sibling;
  });
  expect(detail).toHaveBeenCalledTimes(2);
  expect(result.current.positions?.[0]?.tokenValue).toBe("10");
});

it("exposes a failed cold completion refresh through the portfolio error state", async () => {
  const { requests } = stubPositionReads();
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  let failure: Promise<unknown> = Promise.resolve();
  act(() => {
    failure = result.current
      .refresh(["deposit"], new Map([["deposit", "new-position"]]))
      .catch((cause) => cause);
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => requests[1]?.answer(503));
  await waitFor(() => expect(requests).toHaveLength(3));
  await act(async () => {
    requests[2]?.answer(503);
    expect(await failure).toBeInstanceOf(Error);
  });
  await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
  expect(result.current.positions).toBeUndefined();
  await act(async () => requests[0]?.answer(503));
});

it("refreshes the full portfolio if completion arrives before the initial collection", async () => {
  const { requests } = stubPositionReads();
  const detail = vi.spyOn(earnDashboardClient, "position");
  const { result } = renderHook(() => useEarnVaultPositions(), { wrapper });
  await waitFor(() => expect(requests).toHaveLength(1));
  let refreshing: Promise<unknown> | undefined;
  act(() => {
    refreshing = result.current.refresh(["deposit"], new Map([["deposit", "new-position"]]));
  });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(detail).not.toHaveBeenCalled();
  await act(async () => {
    requests[1]?.answer();
    await refreshing;
  });
  expect(result.current.positions?.some(({ id }) => id === "position")).toBe(true);
  await act(async () => requests[0]?.answer());
});
