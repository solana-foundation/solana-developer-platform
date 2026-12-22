import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it, vi } from "vitest";
import type { PositionLedgerTotals } from "@/db/repositories/earn-movements.repository";
import {
  combineSettledPrincipals,
  earnedFigures,
  holdingPrincipal,
  readSettledPrincipals,
  replayHolding,
  settledPrincipal,
  settledPrincipalOf,
} from "./position-ledger";

const mint = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const settled: PositionLedgerTotals = {
  events: [
    {
      kind: "deposit",
      at: "2026-11-20T00:00:00.000Z",
      id: "a",
      amount: "4",
      shares: "3",
      before: null,
    },
    {
      kind: "withdrawal",
      at: "2026-11-21T00:00:00.000Z",
      id: "b",
      amount: "1.5",
      shares: "1",
      before: "3",
    },
  ],
  preparedOwnerTransaction: false,
  sharedHolding: false,
  siblingEvents: [],
  siblingsReadyForObservation: false,
  finalizedDeposits: "4",
  unvaluedDepositCount: 0,
  finalizedWithdrawals: "1.5",
  finalizedWithdrawalCount: 1,
  unvaluedWithdrawalCount: 0,
  unsettledMovementCount: 0,
  openWithdrawalRequestCount: 0,
  recentChangeCount: 0,
};
const principal = (deposits: string, payouts: string, changedNearLiveRead: boolean) => ({
  deposits,
  payouts,
  changedNearLiveRead,
});

describe("Earn position ledger", () => {
  it("states a principal only while every movement is settled and valued", () => {
    expect(settledPrincipal(settled, mint)).toMatchObject({
      events: settled.events,
      tokenDecimals: 6,
      changedNearLiveRead: false,
    });
    for (const count of [
      "unvaluedDepositCount",
      "unvaluedWithdrawalCount",
      "unsettledMovementCount",
      "openWithdrawalRequestCount",
    ] as const) {
      expect(settledPrincipal({ ...settled, [count]: 1 }, mint)).toBeNull();
    }
    expect(settledPrincipal(undefined, mint)).toBeNull();
    expect(settledPrincipal(settled, "unknown-mint")).toBeNull();
    expect(settledPrincipal({ ...settled, recentChangeCount: 2 }, mint)?.changedNearLiveRead).toBe(
      true
    );
  });

  it("keeps a sibling claim until its cancelled operator redemption has no SDP units left", () => {
    const cancelled = {
      kind: "cancelled" as const,
      id: "operator",
      at: "2026-11-17T00:00:00.000Z",
      closedAt: "2026-11-18T00:00:00.000Z",
      before: "2",
      shares: "2",
      amount: null,
      intermediateMint: mint,
      intermediateAmount: "3",
    };
    // This claim owns its own receipts. The other deposit in `settled`
    // lands after the recovery, when the wallet can start a new period.
    const events = [
      {
        kind: "deposit" as const,
        id: "operator-deposit",
        at: "2026-11-16T00:00:00.000Z",
        amount: "3",
        shares: "2",
        before: "0",
      },
      cancelled,
    ];
    expect(settledPrincipal({ ...settled, siblingEvents: [events] }, mint)?.sharedHolding).toBe(
      true
    );
    const empty = {
      kind: "balance" as const,
      id: "after-recovery",
      at: "2026-11-19T00:00:00.000Z",
      newestSlot: 10,
      shares: "0",
      intermediateMint: mint,
      intermediateAmount: "0",
    };
    const recovered = settledPrincipal({ ...settled, siblingEvents: [[...events, empty]] }, mint);
    expect(recovered?.sharedHolding).toBe(false);
    if (!recovered) throw new Error("Missing recovered claim");
    expect(
      replayHolding([recovered], { shares: "2", withdrawableShares: "2", tokenValue: "3" })
        .principal
    ).toMatchObject({ deposits: "4", payouts: "1.5" });
  });

  it("replays shared claims together and never substitutes the whole wallet value", () => {
    const claim = settledPrincipal({ ...settled, sharedHolding: true }, mint);
    if (!claim) throw new Error("Missing settled claim");
    const first = { claim, principal: null };
    const second = {
      claim: {
        ...claim,
        events: [
          {
            kind: "deposit" as const,
            id: "c",
            at: "2026-11-22T00:00:00.000Z",
            amount: "4",
            shares: "2",
            before: null,
          },
        ],
      },
      principal: null,
    };
    const live = { shares: "8", withdrawableShares: "8", tokenValue: "20" };
    expect(holdingPrincipal([first], live)).toBeNull();
    expect(holdingPrincipal([first, second], live)).toMatchObject({
      ...principal("8", "1.5", false),
      attribution: { sdpTokenValue: "10", externalTokenValue: "10" },
    });
    expect(holdingPrincipal([null, first], live)).toBeNull();
    const pending = { ...first, claim: { ...claim, preparedOwnerTransaction: true } };
    expect(holdingPrincipal([pending, second], live)).toBeNull();
  });

  it("permits a matching post-exit confirmation during an abandoned prepare", () => {
    const claim = settledPrincipal(
      {
        ...settled,
        preparedOwnerTransaction: true,
        events: settled.events.map((event) =>
          event.kind === "withdrawal" ? { ...event, before: null } : event
        ),
      },
      mint
    );
    if (!claim) throw new Error("Missing settled claim");
    const live = { shares: "2", withdrawableShares: "2", tokenValue: "3" };
    expect(replayHolding([claim], live)).toMatchObject({
      principal: { deposits: "4", payouts: "1.5", attribution: { lifetimeEarned: "0.5" } },
      observation: { shares: "2" },
    });
    expect(replayHolding([claim], { ...live, shares: "3" })).toEqual({ principal: null });
  });

  it.each([100, 101])(
    "checks bank %i against the cancellation slot as well as the request",
    async (slot) => {
      const totals: PositionLedgerTotals = {
        ...settled,
        events: [
          ...settled.events,
          {
            kind: "cancelled",
            id: "escrow",
            at: "2026-11-22T00:00:00.000Z",
            closedAt: "2026-11-23T00:00:00.000Z",
            before: "2",
            shares: "2",
            amount: null,
            intermediateMint: null,
            intermediateAmount: null,
            slot: "99",
            closingSlot: "101",
          },
        ],
      };
      const { unverified, principals, batch } = await readSettledPrincipals(
        { aggregatePositionLedgers: async () => new Map([["tracked", totals]]) },
        { organizationId: "org", environment: "sandbox" },
        [{ id: "tracked", token_mint: mint, cost_basis_known: true }],
        Date.parse("2026-12-04T12:00:00.000Z"),
        new Map([
          [
            "tracked",
            {
              shares: "2",
              withdrawableShares: "2",
              tokenValue: "3",
              slots: { oldest: slot, newest: 101 },
            },
          ],
        ])
      );
      expect(unverified.has("tracked")).toBe(slot < 101);
      expect(principals.get("tracked") === null).toBe(slot < 101);
      expect(batch.observations).toEqual([]);
    }
  );

  it("dates the live balance before a concurrent exit can pass the ledger query", async () => {
    const start = Date.parse("2026-12-04T12:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 1);
    try {
      const { batch } = await readSettledPrincipals(
        {
          aggregatePositionLedgers: async () => {
            clock.mockReturnValue(start + 3);
            return new Map([["tracked", settled]]);
          },
        },
        { organizationId: "org", environment: "sandbox" },
        [{ id: "tracked", token_mint: mint, cost_basis_known: true }],
        start,
        new Map([
          [
            "tracked",
            {
              shares: "3",
              withdrawableShares: "3",
              tokenValue: "4",
              slots: { oldest: 100, newest: 100 },
            },
          ],
        ])
      );
      expect(batch.observedAt).toBe(new Date(start + 1).toISOString());
      expect(batch.observations).toMatchObject([{ positionId: "tracked", shares: "3" }]);
    } finally {
      clock.mockRestore();
    }
  });

  it("derives signed figures from unsigned ledger sums", () => {
    expect(earnedFigures(principal("4", "1.5", false), "10")).toEqual({
      costBasis: "2.5",
      earned: "7.5",
    });
    expect(earnedFigures(principal("4", "5", false), "10")).toEqual({
      costBasis: "-1",
      earned: "11",
    });
    expect(earnedFigures(principal("10", "0", false), "9.5")).toEqual({
      costBasis: "10",
      earned: "-0.5",
    });
    expect(earnedFigures(null, "10")).toEqual({ costBasis: null, earned: null });
  });

  it("keeps a sub-cent withdrawal-quote difference exact and withholds it during settlement", () => {
    expect(earnedFigures(principal("0.5", "0", false), "0.499999")).toEqual({
      costBasis: "0.5",
      earned: "-0.000001",
    });
    expect(earnedFigures(principal("0.5", "0", true), "0.499999").earned).toBeNull();
  });

  it("combines claims only when every one is known", () => {
    expect(
      combineSettledPrincipals([principal("3", "0", false), principal("2", "0.5", false)])
    ).toEqual(principal("5", "0.5", false));
    expect(
      combineSettledPrincipals([principal("3", "0", false), principal("2", "0", true)])
    ).toEqual(principal("5", "0", true));
    expect(combineSettledPrincipals([principal("3", "0", false), null])).toBeNull();
  });

  it("propagates failures of the required ledger read", async () => {
    const failure = new Error("Ledger unavailable");
    await expect(
      readSettledPrincipals(
        { aggregatePositionLedgers: vi.fn().mockRejectedValue(failure) },
        { organizationId: "org", environment: "sandbox" },
        [{ id: "tracked", token_mint: mint, cost_basis_known: true }],
        Date.now(),
        new Map()
      )
    ).rejects.toBe(failure);
  });

  it("reads the ledger once, only for holdings with known history", async () => {
    const aggregatePositionLedgers = vi.fn(async () => new Map([["tracked", settled]]));
    const startedAt = Date.parse("2026-12-04T12:00:00.000Z");
    // Imported and discovered holdings both carry token_mint: mint, cost_basis_known: false.
    const { principals, batch } = await readSettledPrincipals(
      { aggregatePositionLedgers },
      { organizationId: "org", environment: "sandbox" },
      [
        { id: "tracked", token_mint: mint, cost_basis_known: true },
        { id: "unread", token_mint: mint, cost_basis_known: true },
        { id: "imported", token_mint: mint, cost_basis_known: false },
        { id: "discovered", token_mint: mint, cost_basis_known: false },
      ],
      startedAt,
      new Map()
    );
    expect(batch.observations).toEqual([]);
    expect(aggregatePositionLedgers).toHaveBeenCalledTimes(1);
    expect(aggregatePositionLedgers).toHaveBeenCalledWith({
      organizationId: "org",
      environment: "sandbox",
      positionIds: ["tracked", "unread"],
      changedSince: "2026-12-04T11:59:30.000Z",
    });
    expect(principals).toEqual(
      new Map([
        [
          "tracked",
          {
            claim: settledPrincipal(settled, mint),
            principal: { ...principal("4", "1.5", false), periodStartedAt: settled.events[0].at },
          },
        ],
        ["unread", null],
        ["imported", null],
        ["discovered", null],
      ])
    );
    expect(settledPrincipalOf(principals, "imported")).toBeNull();
    expect(() => settledPrincipalOf(principals, "never-read")).toThrow(
      "Earn position is missing its ledger read"
    );
  });
});
