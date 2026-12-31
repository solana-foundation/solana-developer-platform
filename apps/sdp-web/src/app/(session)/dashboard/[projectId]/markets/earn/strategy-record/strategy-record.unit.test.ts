import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import type { Operation, OperationSource } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { describe, expect, it } from "vitest";
import type { HoldingsStrategy } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import {
  testCancellation,
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import {
  findRecordStrategy,
  mapFigure,
  type StrategyRecordPositionInput,
  type StrategyRecordReads,
  strategyRecordDeployment,
  strategyRecordFacts,
  strategyRecordHoldings,
  strategyRecordIncoming,
  strategyRecordLastTransaction,
  strategyRecordRequests,
  strategyRecordState,
  strategyRecordWithdrawals,
} from "./strategy-record";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const USDY = requiredWellKnownMint("USDY", "mainnet-beta");
const KEY = JSON.stringify(["kamino", "vault-steakhouse"]);

function strategy(overrides: Partial<HoldingsStrategy> = {}): HoldingsStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    id: "strategy-steakhouse",
    provider: "kamino",
    providerReference: "vault-steakhouse",
    name: "Steakhouse USDC",
    sourceKind: "defi",
    depositMints: [USDC],
    shareMint: "share-steakhouse",
    apyType: "variable",
    currentApy: "0.062",
    liquidityTerm: "instant",
    riskMetadata: { tvlUsd: 31_000_000, curator: "steakhouse" },
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    capabilities: { deposit: true, withdraw: true },
    ...overrides,
  };
}

/** A strategy as a provider that publishes nothing but its catalogue row lists it. */
function bareStrategy(): HoldingsStrategy {
  const { currentApy: _apy, riskMetadata: _risk, shareMint: _share, ...rest } = strategy();
  return rest;
}

function position(
  overrides: Partial<StrategyRecordPositionInput> = {}
): StrategyRecordPositionInput {
  return {
    id: "position-1",
    provider: "kamino",
    providerReference: "vault-steakhouse",
    closedAt: null,
    createdAt: "2026-09-02T10:00:00Z",
    custodyWalletId: "wallet-1",
    shareMint: "share-steakhouse",
    shares: "1000",
    tokenMint: USDC,
    tokenValue: "1203.92",
    costBasis: "1200",
    earned: "3.92",
    ...overrides,
  };
}

function summary(
  totalsByToken: { costBasis: string | null; earned: string | null; tokenValue?: string }[]
): Pick<EarnCorePositionSummary, "costBasisCoverage" | "totalsByStrategy" | "totalsByToken"> {
  const tokenTotals = totalsByToken.map((total) => ({
    tokenMint: USDC,
    walletCount: 1,
    positionCount: 1,
    unavailablePositionCount: 0,
    tokenValue: "1845.99",
    ...total,
  }));
  return {
    costBasisCoverage: "complete",
    totalsByToken: tokenTotals,
    totalsByStrategy: [
      {
        provider: "kamino",
        providerReference: "vault-steakhouse",
        label: "Steakhouse USDC",
        walletCount: 1,
        positionCount: 1,
        totalsByToken: tokenTotals,
      },
    ],
  };
}

function reads(overrides: Partial<StrategyRecordReads> = {}): StrategyRecordReads {
  return {
    positions: [position()],
    positionsError: false,
    summary: summary([{ costBasis: "1840", earned: "5.99" }]),
    movingStrategyKeys: new Set(),
    settlingStrategyKeys: new Set(),
    unrecordedShareMints: new Set(),
    witnessPending: false,
    refreshing: false,
    operations: [],
    feedPending: false,
    ...overrides,
  };
}

function withdrawal(changes: Partial<Operation> & { positionId?: string } = {}): Operation {
  const { positionId = "position-1", ...rest } = changes;
  return testEarnOperation({
    id: `withdraw-${positionId}`,
    kind: "earn.withdraw",
    status: "settling",
    intent: {
      kind: "earn.withdraw",
      positionId,
      amount: { kind: "token", mint: USDC, value: "500" },
    },
    ...rest,
  });
}

describe("findRecordStrategy", () => {
  const shelf = [strategy(), strategy({ id: "strategy-preview", hostCluster: "mainnet-beta" })];

  it("finds a strategy any shelf returned while another still reads or failed", () => {
    expect(
      findRecordStrategy("strategy-preview", { strategies: shelf, loading: true, failed: true })
    ).toEqual({ kind: "found", strategy: shelf[1] });
  });

  it("waits while a shelf reads, and calls a strategy missing only once every shelf answered", () => {
    const missing = { strategies: shelf, loading: false, failed: false };
    expect(findRecordStrategy("strategy-gone", { ...missing, loading: true })).toEqual({
      kind: "loading",
    });
    expect(findRecordStrategy("strategy-gone", { ...missing, failed: true })).toEqual({
      kind: "failed",
    });
    expect(findRecordStrategy("strategy-gone", missing)).toEqual({ kind: "not_found" });
  });
});

describe("mapFigure", () => {
  it("writes a value, and keeps the reason a figure is missing", () => {
    expect(mapFigure({ kind: "value", value: "5" }, (value) => `$${value}`)).toEqual({
      kind: "value",
      value: "$5",
    });
    for (const kind of ["pending", "unread", "settling", "expired", "unpublished"] as const) {
      expect(mapFigure({ kind }, () => "written")).toEqual({ kind });
    }
  });

  it("reads a value it can't write as unread", () => {
    expect(mapFigure({ kind: "value", value: "5" }, () => undefined)).toEqual({ kind: "unread" });
  });
});

describe("strategyRecordHoldings", () => {
  it("states the position, its signed ledger figures and its shares", () => {
    const holdings = strategyRecordHoldings(
      strategy(),
      reads({
        positions: [
          position(),
          position({
            id: "position-2",
            custodyWalletId: "wallet-2",
            createdAt: "2026-09-08T10:00:00Z",
            shares: "839.91",
            tokenValue: "642.07",
            earned: "2.07",
          }),
        ],
      })
    );
    expect(holdings).toMatchObject({
      kind: "held",
      position: {
        unit: { mint: USDC },
        value: { kind: "value", value: "1845.99" },
        shares: { kind: "value", value: "1839.91" },
        earned: { kind: "value", value: "5.99" },
        deposited: { kind: "value", value: "1840" },
      },
    });
  });

  it("withholds partial ledger totals and never sums incompatible wallet amounts", () => {
    const mixed = (tokenMint: string) =>
      strategyRecordHoldings(
        strategy(),
        reads({ positions: [position(), position({ id: "second", tokenMint })] })
      );
    expect(mixed(requiredWellKnownMint("USDG", "mainnet-beta"))).toMatchObject({
      position: {
        unit: "USD",
        earned: { kind: "unread" },
        deposited: { kind: "unread" },
        wallets: [{ unit: "USD", value: { kind: "value", value: "2407.84" } }],
      },
    });
    expect(mixed(USDY)).toMatchObject({
      position: {
        value: { kind: "unread" },
        earned: { kind: "unread" },
        deposited: { kind: "unread" },
        wallets: [{ value: { kind: "unread" }, earned: undefined }],
      },
    });
  });

  it("keeps a loss and payouts beyond deposits signed", () => {
    const holdings = strategyRecordHoldings(
      strategy(),
      reads({ summary: summary([{ costBasis: "-120.5", earned: "-3.1" }]) })
    );
    expect(holdings).toMatchObject({
      position: {
        earned: { kind: "value", value: "-3.1" },
        deposited: { kind: "value", value: "-120.5" },
      },
    });
  });

  it("counts a pending withdrawal, and waits for the payout where its provider sets the amount", () => {
    const held = (tokenValue: string | undefined, inWallet = "0") =>
      strategyRecordHoldings(
        strategy(),
        reads({
          positions: [
            position({ shares: inWallet, tokenValue: inWallet, pendingExit: { tokenValue } }),
          ],
        })
      );
    expect(held("100")).toMatchObject({ position: { value: { kind: "value", value: "100" } } });
    // What its wallet still has would understate it, for the strategy and for that wallet.
    for (const inWallet of ["0", "20"]) {
      expect(held(undefined, inWallet)).toMatchObject({
        position: {
          value: { kind: "settling" },
          wallets: [{ walletId: "wallet-1", value: { kind: "settling" } }],
        },
      });
    }
  });

  it("states no ledger figure without a position whose every share is with its provider", () => {
    // The API's totals leave that position out, so these are the other wallet's alone.
    const emptied = position({
      id: "position-2",
      custodyWalletId: "wallet-2",
      shares: "0",
      tokenValue: "0",
      costBasis: null,
      earned: null,
      pendingExit: { tokenValue: "100" },
    });
    expect(
      strategyRecordHoldings(
        strategy(),
        reads({ positions: [position(), emptied], settlingStrategyKeys: new Set([KEY]) })
      )
    ).toMatchObject({
      position: {
        value: { kind: "value", value: "1303.92" },
        earned: { kind: "settling" },
        deposited: { kind: "settling" },
      },
    });
  });

  it("refreshes earned while the API withholds it for a settlement, and reads it unread otherwise", () => {
    const withheld = strategyRecordHoldings(
      strategy(),
      reads({ summary: summary([{ costBasis: "1840", earned: null }]) })
    );
    expect(withheld).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "value", value: "1840" } },
    });

    const moving = strategyRecordHoldings(
      strategy(),
      reads({
        summary: summary([{ costBasis: null, earned: null }]),
        movingStrategyKeys: new Set([KEY]),
      })
    );
    expect(moving).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "pending" } },
    });

    const settling = strategyRecordHoldings(
      strategy(),
      reads({
        summary: summary([{ costBasis: null, earned: null }]),
        settlingStrategyKeys: new Set([KEY]),
      })
    );
    expect(settling).toMatchObject({
      position: { earned: { kind: "settling" }, deposited: { kind: "settling" } },
    });

    // Until the feed answers, which wait it is cannot be told.
    const unanswered = strategyRecordHoldings(
      strategy(),
      reads({
        summary: summary([{ costBasis: null, earned: null }]),
        operations: undefined,
        feedPending: true,
      })
    );
    expect(unanswered).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "pending" } },
    });

    const lasting = strategyRecordHoldings(
      strategy(),
      reads({ summary: summary([{ costBasis: null, earned: null }]) })
    );
    expect(lasting).toMatchObject({
      position: { earned: { kind: "unread" }, deposited: { kind: "unread" } },
    });
  });

  it("says a withdrawal expired once it went unpaid, since nothing settles until it is cancelled", () => {
    const held = (...operations: Operation[]) =>
      strategyRecordHoldings(
        strategy(),
        reads({
          positions: [position({ pendingExit: { tokenValue: "100" } })],
          summary: summary([{ costBasis: null, earned: null }]),
          settlingStrategyKeys: new Set([KEY]),
          operations,
        })
      );
    const both = (kind: "settling" | "expired") => ({
      position: { earned: { kind }, deposited: { kind } },
    });
    const waiting = testPendingWithdrawal({ id: "withdrawal-2" }, "solver_queue");
    expect(held(waiting)).toMatchObject(both("settling"));
    expect(held(testUnpaidWithdrawal())).toMatchObject(both("expired"));
    // One still waiting on its provider doesn't hide the one that needs someone.
    expect(held(waiting, testUnpaidWithdrawal())).toMatchObject(both("expired"));
  });

  it("says what earned and net principal wait for while the tokens held share no unit", () => {
    const positions = [position(), position({ id: "second", tokenMint: USDY })];
    const ledger = (overrides: Partial<StrategyRecordReads> = {}) =>
      strategyRecordHoldings(strategy(), reads({ positions, ...overrides }));
    const both = (kind: string) => ({ position: { earned: { kind }, deposited: { kind } } });
    const certified = summary([{ costBasis: "1840", earned: "5.99" }]);
    expect(ledger({ summary: undefined, lastCertifiedSummary: certified })).toMatchObject(
      both("pending")
    );
    expect(ledger({ operations: undefined, feedPending: true })).toMatchObject(both("pending"));
    expect(ledger({ settlingStrategyKeys: new Set([KEY]) })).toMatchObject(both("settling"));
    expect(ledger()).toMatchObject(both("unread"));
  });

  it("waits for a payout still to come before it says the tokens held share no unit", () => {
    const held = (tokenValue?: string) =>
      strategyRecordHoldings(
        strategy(),
        reads({
          positions: [
            position({ pendingExit: { tokenValue } }),
            position({ id: "second", tokenMint: USDY }),
          ],
        })
      );
    const both = (kind: string) => ({
      position: { value: { kind }, wallets: [{ value: { kind } }] },
    });
    expect(held()).toMatchObject(both("settling"));
    expect(held("100")).toMatchObject(both("unread"));
  });

  it("reads net principal from the open positions while a targeted read withholds the summary", () => {
    const certified = summary([{ costBasis: "1840", earned: "5.99" }]);
    const withheld = (overrides: Partial<StrategyRecordReads>) =>
      strategyRecordHoldings(
        strategy(),
        reads({ summary: undefined, lastCertifiedSummary: certified, ...overrides })
      );
    // The targeted read states each position fresh; the last full read predates the movement.
    // The summary's net principal is the positions' sum, but its earned counts a holding two
    // positions claim at its value once, so earned waits for the next full read.
    expect(
      withheld({
        positions: [
          position(),
          position({ id: "position-2", custodyWalletId: "wallet-2", costBasis: "-200.5" }),
        ],
      })
    ).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "value", value: "999.5" } },
    });
    // One position the ledger can't state yet holds back the strategy's figure, as the summary's.
    expect(
      withheld({
        positions: [
          position(),
          position({
            id: "position-2",
            custodyWalletId: "wallet-2",
            costBasis: null,
            earned: null,
          }),
        ],
      })
    ).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "pending" } },
    });
    // Balances still settling, or a scope whose next total won't state one, add no figure.
    expect(withheld({ refreshing: true })).toMatchObject({
      position: { earned: { kind: "pending" }, deposited: { kind: "pending" } },
    });
    expect(
      withheld({ lastCertifiedSummary: { ...certified, costBasisCoverage: "unknown" } })
    ).toMatchObject({
      position: { earned: { kind: "unread" }, deposited: { kind: "unread" } },
    });
  });

  it("reads every ledger figure unread once a positions read fails over a stale one", () => {
    expect(strategyRecordHoldings(strategy(), reads({ positionsError: true }))).toMatchObject({
      position: { earned: { kind: "unread" }, deposited: { kind: "unread" } },
    });
  });

  it("is loading or failed until positions read, and holds nothing without an open position", () => {
    expect(strategyRecordHoldings(strategy(), reads({ positions: undefined }))).toEqual({
      kind: "loading",
    });
    expect(
      strategyRecordHoldings(strategy(), reads({ positions: undefined, positionsError: true }))
    ).toEqual({ kind: "failed" });
    expect(
      strategyRecordHoldings(
        strategy(),
        reads({
          positions: [
            position({ closedAt: "2026-10-01T00:00:00Z" }),
            position({ id: "elsewhere", providerReference: "vault-other" }),
            position({ id: "escrowed", shares: "0" }),
          ],
        })
      )
    ).toEqual({ kind: "none" });
  });

  it("shows no holding once every position in the strategy is closed", () => {
    expect(
      strategyRecordHoldings(
        strategy(),
        reads({
          positions: [
            position({ closedAt: "2026-10-01T00:00:00Z" }),
            position({ id: "elsewhere", providerReference: "vault-other" }),
          ],
        })
      )
    ).toEqual({ kind: "none" });
  });

  it("claims no absence without the witness of unrecorded shares", () => {
    const empty = { positions: [], unrecordedShareMints: undefined };
    expect(strategyRecordHoldings(strategy(), reads({ ...empty, witnessPending: true }))).toEqual({
      kind: "loading",
    });
    expect(strategyRecordHoldings(strategy(), reads(empty))).toEqual({ kind: "failed" });
  });

  it("states what SDP recorded while a wallet holds shares no position records", () => {
    const unrecordedShareMints = new Set(["share-steakhouse"]);
    const recorded = strategyRecordHoldings(strategy(), reads());
    if (recorded.kind !== "held") throw new Error("Expected a recorded holding");
    expect(recorded.position.unrecordedShares).toBe(false);
    expect(strategyRecordHoldings(strategy(), reads({ unrecordedShareMints }))).toEqual({
      kind: "held",
      position: { ...recorded.position, unrecordedShares: true },
    });

    expect(
      strategyRecordHoldings(strategy(), reads({ positions: [], unrecordedShareMints }))
    ).toEqual({ kind: "unrecorded" });

    // Until a read says whether one does, no one can say what the figures leave out.
    const unwitnessed = (witnessPending: boolean) =>
      strategyRecordHoldings(
        strategy(),
        reads({ unrecordedShareMints: undefined, witnessPending })
      );
    expect(unwitnessed(false)).toMatchObject({
      kind: "held",
      position: { value: { kind: "unread" }, shares: { kind: "unread" }, wallets: [] },
    });
    expect(unwitnessed(true)).toMatchObject({
      position: { value: { kind: "pending" }, shares: { kind: "pending" } },
    });
  });

  it("withholds the previous position and wallet earnings while balances settle", () => {
    expect(strategyRecordHoldings(strategy(), reads({ refreshing: true }))).toMatchObject({
      position: {
        value: { kind: "pending" },
        shares: { kind: "pending" },
        earned: { kind: "pending" },
        deposited: { kind: "pending" },
        wallets: [{ earned: undefined }],
      },
    });
  });

  it("waits as one while balances settle, even where the tokens held share no unit", () => {
    const positions = [position(), position({ id: "second", tokenMint: USDY })];
    const pending = { kind: "pending" };
    expect(
      strategyRecordHoldings(strategy(), reads({ positions, refreshing: true }))
    ).toMatchObject({
      position: {
        value: pending,
        shares: pending,
        earned: pending,
        deposited: pending,
        wallets: [{ value: pending }],
      },
    });
  });

  it("keeps each wallet's place while balances refresh", () => {
    const positions = [
      position({ id: "small", custodyWalletId: "wallet-small", tokenValue: "50" }),
      position(),
    ];
    const order = (refreshing: boolean) => {
      const holdings = strategyRecordHoldings(strategy(), reads({ positions, refreshing }));
      return holdings.kind === "held" && holdings.position.wallets.map(({ walletId }) => walletId);
    };
    expect(order(false)).toEqual(["wallet-1", "wallet-small"]);
    expect(order(true)).toEqual(order(false));
  });

  it("keeps the current deposit date while valuation is unavailable after a full exit", () => {
    const periodStartedAt = "2026-12-01T10:00:00.000Z";
    const result = strategyRecordHoldings(
      strategy(),
      reads({
        positions: [position({ periodStartedAt, earned: null })],
      })
    );
    expect(result).toMatchObject({ position: { wallets: [{ since: periodStartedAt }] } });
  });

  it("lists each wallet largest first, dropping a clause it cannot state", () => {
    const holdings = strategyRecordHoldings(
      strategy(),
      reads({
        positions: [
          position({
            id: "small",
            custodyWalletId: "wallet-small",
            tokenValue: "50",
            earned: null,
          }),
          position(),
          position({
            id: "discovered",
            custodyWalletId: "wallet-1",
            createdAt: null,
            tokenValue: "10",
            earned: "0.5",
          }),
        ],
        operations: [
          testEarnOperation({
            status: "queued",
            intent: {
              kind: "earn.deposit",
              strategyId: "strategy-steakhouse",
              source: { walletId: "wallet-small" },
              amount: { mint: USDC, value: "250" },
            },
          }),
        ],
      })
    );
    expect(holdings.kind === "held" && holdings.position.wallets).toEqual([
      {
        walletId: "wallet-1",
        unit: { mint: USDC },
        value: { kind: "value", value: "1213.92" },
        earned: "4.42",
        since: undefined,
        incoming: [],
      },
      {
        walletId: "wallet-small",
        unit: { mint: USDC },
        value: { kind: "value", value: "50" },
        earned: undefined,
        since: "2026-09-02T10:00:00Z",
        incoming: [{ unit: "USD", value: "250" }],
      },
    ]);
  });
});

describe("strategyRecordIncoming", () => {
  it("sums custody deposits still moving into the strategy, per wallet and unit", () => {
    const deposit = (id: string, walletId: string, value: string, status: Operation["status"]) =>
      testEarnOperation({
        id,
        status,
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy-steakhouse",
          source: { walletId },
          amount: { mint: USDC, value },
        },
      });
    const incoming = strategyRecordIncoming(
      [
        deposit("a", "wallet-1", "100", "queued"),
        deposit("b", "wallet-1", "150.5", "settling"),
        deposit("c", "wallet-2", "20", "awaiting_signature"),
        deposit("done", "wallet-1", "999", "completed"),
        deposit("unsent", "wallet-1", "999", "prepared"),
        testEarnOperation({
          id: "external",
          status: "queued",
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy-steakhouse",
            source: { ownerAddress: "owner" },
            amount: { mint: USDC, value: "999" },
          },
        }),
      ],
      strategy()
    );
    expect(incoming.byWallet.get("wallet-1")).toEqual([{ unit: "USD", value: "250.5" }]);
    expect(incoming.total).toEqual([{ unit: "USD", value: "270.5" }]);
  });
});

describe("strategyRecordState", () => {
  const held = strategyRecordHoldings(strategy(), reads());

  it("reads its newest withdrawal under way, from a position it emptied included", () => {
    const withdrawals = strategyRecordWithdrawals(
      [
        withdrawal({ positionId: "escrowed" }),
        withdrawal({ id: "withdraw-2", positionId: "escrowed" }),
        withdrawal({ id: "done", status: "completed" }),
        withdrawal({ id: "other", positionId: "position-other" }),
      ],
      strategy(),
      new Set(["escrowed", "position-1"])
    );
    expect(withdrawals.map(({ id }) => id)).toEqual(["withdraw-escrowed", "withdraw-2"]);
    expect(strategyRecordState("available", { kind: "none" }, withdrawals)).toEqual({
      kind: "withdrawing",
      count: 2,
      word: "withdrawalPending",
      amount: { unit: "USD", value: "1000" },
    });
  });

  it("counts a withdrawal of everything at its quote, and names no amount without one", () => {
    const beside = (all: Operation) =>
      strategyRecordState(
        "available",
        held,
        strategyRecordWithdrawals(
          [withdrawal({ status: "submitted" }), all],
          strategy(),
          new Set(["position-1"])
        )
      );
    expect(beside(testPendingWithdrawal())).toMatchObject({
      amount: { unit: "USD", value: "600" },
    });
    // wYLDS pays par in USDC, and only its own request names it.
    const redeemed = { kind: "intermediate", mint: "wylds", value: "100" } as const;
    const redemption = testPendingWithdrawal({
      intent: { kind: "earn.withdraw", positionId: "position-1", amount: redeemed },
    });
    expect(beside(redemption)).toMatchObject({ amount: { unit: "USD", value: "600" } });
    expect(beside(testPendingWithdrawal({}, "provider_order"))).toEqual({
      kind: "withdrawing",
      count: 2,
      word: "withdrawing",
      amount: undefined,
    });
  });

  it("matches a withdrawal SDP recorded against the strategy", () => {
    const recorded = withdrawal({
      positionId: "untracked",
      result: {
        positionId: "untracked",
        strategyId: "strategy-steakhouse",
        signature: null,
        source: { walletId: "wallet-1" },
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    expect(strategyRecordWithdrawals([recorded], strategy(), new Set())).toEqual([recorded]);
    const customer = withdrawal({
      positionId: "customer",
      result: {
        positionId: "customer",
        strategyId: "strategy-steakhouse",
        signature: null,
        source: { ownerAddress: "owner" },
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    expect(strategyRecordWithdrawals([customer], strategy(), new Set())).toEqual([]);
  });

  it("reads a holding unread until the feed says what is leaving it", () => {
    expect(strategyRecordState("available", held, undefined)).toEqual({ kind: "unread" });
    expect(strategyRecordState("available", held, [])).toEqual({ kind: "active" });
    // The deposit verdict needs no feed.
    expect(strategyRecordState("available", { kind: "failed" }, undefined)).toEqual({
      kind: "open",
    });
  });

  it("reads Active while held, else open or the reason deposits are closed", () => {
    expect(strategyRecordState("region_unavailable", held, [])).toEqual({ kind: "active" });
    expect(strategyRecordState("available", { kind: "none" }, [])).toEqual({
      kind: "open",
    });
    expect(strategyRecordState("available", { kind: "unrecorded" }, [])).toEqual({
      kind: "open",
    });
    expect(strategyRecordState("cluster_unavailable", { kind: "failed" }, [])).toEqual({
      kind: "closed",
      availability: "cluster_unavailable",
    });
  });
});

/** A withdrawal paid in its own transaction, with nothing left to its provider. */
const INSTANT_TERMS: Operation["terms"] = {
  expiresAt: null,
  estimate: null,
  minimum: null,
  fees: null,
  options: [{ id: "direct", label: "Direct", settlement: "instant", estimatedSeconds: null }],
};

describe("strategyRecordRequests", () => {
  const request = (id: string, changes: Partial<Operation> = {}) =>
    withdrawal({
      id,
      resourceRef: { kind: "earn.withdrawal_request", id: `request-${id}` },
      ...changes,
    });
  const recorded = (source: OperationSource) => ({
    positionId: "untracked",
    strategyId: "strategy-steakhouse",
    signature: null,
    source,
    settledAmount: null,
    settlementOutcome: null,
  });

  it("lists waiting requests before returned ones, and paid or plain exits never", () => {
    const requests = strategyRecordRequests(
      [
        request("returned", {
          status: "cancelled",
          result: { ...recorded({ walletId: "wallet-2" }), settlementOutcome: "cancelled" },
        }),
        request("waiting"),
        request("paid", { status: "completed" }),
        request("confirming", { status: "submitted" }),
        withdrawal({ id: "instant", terms: INSTANT_TERMS }),
        withdrawal({ id: "cancelled-preparation", status: "cancelled" }),
        // An order its provider pays later names no request, and waits all the same.
        testPendingWithdrawal({ id: "ordered" }, "provider_order"),
      ],
      strategy(),
      [position()]
    );
    expect(
      requests.map(({ operation, state, walletId }) => [operation.id, state, walletId])
    ).toEqual([
      ["waiting", "waiting", "wallet-1"],
      ["ordered", "waiting", "wallet-1"],
      ["returned", "returned", "wallet-2"],
    ]);
  });

  it("keeps to the project's holding: a customer's request in the strategy is not listed", () => {
    expect(
      strategyRecordRequests(
        [
          request("customer", {
            intent: {
              kind: "earn.withdraw",
              positionId: "customer-position",
              amount: { kind: "all" },
            },
            result: recorded({ ownerAddress: "owner" }),
          }),
          request("custody", {
            intent: { kind: "earn.withdraw", positionId: "untracked", amount: { kind: "all" } },
            result: recorded({ walletId: "wallet-3" }),
          }),
          request("elsewhere", {
            intent: {
              kind: "earn.withdraw",
              positionId: "position-other",
              amount: { kind: "all" },
            },
          }),
        ],
        strategy(),
        [position()]
      ).map(({ operation, walletId }) => [operation.id, walletId])
    ).toEqual([["custody", "wallet-3"]]);
    expect(strategyRecordRequests(undefined, strategy(), [position()])).toEqual([]);
  });

  /** A solver-queue request in the state the API last recorded, with both of its dates. */
  const queued = (
    id: string,
    status: NonNullable<NonNullable<Operation["result"]>["withdrawalRequest"]>["status"],
    positionId = "position-1"
  ) =>
    request(id, {
      intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
      result: {
        ...recorded({ walletId: "wallet-1" }),
        positionId,
        withdrawalRequest: {
          status,
          paymentCanStartAt: "2026-11-20T12:00:00Z",
          sharesRecoverableAfter: "2026-11-27T12:00:00Z",
        },
      },
    });

  it("reads each request's state and date from the API's request record, unpaid ones first", () => {
    const requests = strategyRecordRequests(
      [
        queued("pending", "pending"),
        queued("returning", "cancelling"),
        queued("unknown", "closed_or_unknown"),
        queued("fulfillable", "fulfillable"),
        queued("expired", "expired_cancelable"),
        request("unobserved"),
        request("returned", {
          status: "cancelled",
          createdAt: "2026-11-02T00:00:00Z",
          result: { ...recorded({ walletId: "wallet-1" }), settlementOutcome: "cancelled" },
        }),
      ],
      strategy(),
      [position()]
    );
    expect(requests.map(({ operation, state, date }) => [operation.id, state, date])).toEqual([
      ["expired", "ready", "2026-11-27T12:00:00Z"],
      ["pending", "waiting", "2026-11-20T12:00:00Z"],
      ["fulfillable", "waiting", "2026-11-20T12:00:00Z"],
      ["unobserved", "waiting", undefined],
      // Neither promises a payment, so each dates when it was asked.
      ["unknown", "checking", "2026-11-12T00:00:00Z"],
      ["returning", "returning", "2026-11-12T00:00:00Z"],
      ["returned", "returned", "2026-11-02T00:00:00Z"],
    ]);
  });

  it("lists a cancelled request once: the operation that cancelled it adds no row", () => {
    const requests = strategyRecordRequests(
      [
        testCancellation(testUnpaidWithdrawal({ id: "original" }), {
          status: "completed",
          result: { ...recorded({ walletId: "wallet-1" }), settlementOutcome: "recovered" },
        }),
        testCancellation(testPendingWithdrawal({ id: "other" })),
        request("original", {
          status: "cancelled",
          result: {
            ...recorded({ walletId: "wallet-1" }),
            settlementOutcome: "cancelled",
            withdrawalRequest: {
              status: "cancelled",
              paymentCanStartAt: "2026-11-20T12:00:00Z",
              sharesRecoverableAfter: "2026-11-27T12:00:00Z",
            },
          },
        }),
      ],
      strategy(),
      [position()]
    );
    expect(requests.map(({ operation, state }) => [operation.id, state])).toEqual([
      ["original", "returned"],
    ]);
  });
});

describe("strategyRecordLastTransaction", () => {
  it("picks the newest signed custody movement in the strategy", () => {
    const signed = (id: string, createdAt: string, changes: Partial<Operation> = {}) =>
      testEarnOperation({
        id,
        createdAt,
        result: {
          positionId: "position-1",
          strategyId: "strategy-steakhouse",
          signature: `sig-${id}`,
          source: { walletId: "wallet-1" },
          settledAmount: null,
          settlementOutcome: null,
        },
        ...changes,
      });
    const last = strategyRecordLastTransaction(
      [
        signed("deposit", "2026-09-08T09:47:00Z"),
        withdrawal({
          id: "withdraw",
          createdAt: "2026-09-19T22:41:00Z",
          result: {
            positionId: "position-1",
            signature: "sig-withdraw",
            source: { walletId: "wallet-1" },
            settledAmount: null,
            settlementOutcome: null,
          },
        }),
        signed("other-strategy", "2026-10-01T00:00:00Z", {
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy-other",
            source: { walletId: "wallet-1" },
            amount: { mint: USDC, value: "1" },
          },
        }),
        signed("external", "2026-10-02T00:00:00Z", {
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy-steakhouse",
            source: { ownerAddress: "owner" },
            amount: { mint: USDC, value: "1" },
          },
        }),
        testEarnOperation({ id: "unsigned", createdAt: "2026-10-03T00:00:00Z" }),
      ],
      strategy(),
      new Set(["position-1"])
    );
    expect(last).toEqual({ signature: "sig-withdraw", at: "2026-09-19T22:41:00Z" });
    expect(strategyRecordLastTransaction(undefined, strategy(), new Set())).toBeUndefined();
  });

  it("counts the withdrawal that closed the position, which the read no longer holds", () => {
    const closing = (id: string, createdAt: string, strategyId: string, source: OperationSource) =>
      withdrawal({
        id,
        createdAt,
        status: "completed",
        result: {
          positionId: "position-1",
          strategyId,
          signature: `sig-${id}`,
          source,
          settledAmount: { mint: USDC, value: "1" },
          settlementOutcome: "delivered",
        },
      });
    const custody = { walletId: "wallet-1" };
    const last = strategyRecordLastTransaction(
      [
        closing("customer", "2026-12-18T00:00:00Z", "strategy-steakhouse", {
          ownerAddress: "owner",
        }),
        closing("other-strategy", "2026-12-17T00:00:00Z", "strategy-other", custody),
        closing("closed", "2026-12-16T02:12:47Z", "strategy-steakhouse", custody),
        testEarnOperation({
          id: "failed-deposit",
          createdAt: "2026-12-14T18:14:12Z",
          status: "failed",
          intent: {
            kind: "earn.deposit",
            strategyId: "strategy-steakhouse",
            source: custody,
            amount: { mint: USDC, value: "1" },
          },
          result: {
            positionId: "position-1",
            strategyId: "strategy-steakhouse",
            signature: "sig-failed-deposit",
            source: custody,
            settledAmount: null,
            settlementOutcome: null,
          },
        }),
      ],
      strategy(),
      new Set()
    );
    expect(last).toEqual({ signature: "sig-closed", at: "2026-12-16T02:12:47Z" });
  });
});

describe("strategyRecordFacts", () => {
  it("names every fact a bare strategy lacks, never a zero", () => {
    expect(strategyRecordFacts(bareStrategy())).toEqual({
      curator: { kind: "unpublished" },
      totalDeposits: { kind: "unpublished" },
      deployed: { kind: "unpublished" },
      shareMint: { kind: "unpublished" },
      apy: { kind: "unpublished" },
    });
  });

  it("states the facts a strategy carries", () => {
    expect(
      strategyRecordFacts(
        strategy({
          rate: {
            value: "0.0702",
            measure: "apy",
            basis: "provider_reported",
            observedAt: "2026-12-09T10:00:00Z",
            source: { provider: "kamino", providerReference: "vault-steakhouse" },
          },
        })
      )
    ).toMatchObject({
      curator: { kind: "value", value: "steakhouse" },
      totalDeposits: { kind: "value", value: "31000000" },
      shareMint: { kind: "value", value: "share-steakhouse" },
      apy: { kind: "value", value: { value: "0.0702", observedAt: "2026-12-09T10:00:00Z" } },
    });
  });
});

describe("strategyRecordDeployment", () => {
  const composition = {
    asOf: "2026-12-09T10:00:00Z",
    fetchedAt: "2026-12-09T10:01:00Z",
    allocations: [
      { reserve: "reserve-a", marketName: "Main market", actualPct: "60.25" },
      { reserve: "reserve-b", marketName: "JLP market", actualPct: "39.35" },
    ],
    unallocated: { pct: "0.4" },
  };

  it("deploys everything but the unallocated share, exactly", () => {
    const deployed = strategyRecordDeployment({ composition });
    expect(deployed.kind === "value" && deployed.value.pct).toBe("99.6");
    expect(deployed.kind === "value" && deployed.value.rows).toHaveLength(3);
  });

  it("publishes nothing for a snapshot naming no capital", () => {
    expect(
      strategyRecordDeployment({
        composition: { ...composition, allocations: [], unallocated: { pct: "0" } },
      })
    ).toEqual({ kind: "unpublished" });
  });
});
