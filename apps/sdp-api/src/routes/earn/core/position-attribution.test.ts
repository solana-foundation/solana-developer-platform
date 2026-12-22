import { addDecimalAmounts } from "@sdp/payments/decimal";
import { describe, expect, it } from "vitest";
import type { PositionAccountingEvent } from "@/db/repositories/earn-movements.repository";
import { replayPosition as replayAtMintPrecision } from "./position-attribution";

const replayPosition = (
  events: readonly PositionAccountingEvent[],
  value: Parameters<typeof replayAtMintPrecision>[1]
) => replayAtMintPrecision(events, value, 6);

const time = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
const deposit = (shares: string, amount: string, n = 1) => ({
  kind: "deposit" as const,
  at: time(n),
  id: `deposit-${n}`,
  shares,
  amount,
  before: null,
});
const withdraw = (shares: string, amount: string, n: number): PositionAccountingEvent => ({
  kind: "withdrawal",
  at: time(n),
  id: `withdraw-${n}`,
  shares,
  amount,
  before: null,
});
const balance = (shares: string, n: number, intermediateAmount = "0"): PositionAccountingEvent => ({
  kind: "balance",
  newestSlot: n,
  at: time(n),
  id: `balance-${n}`,
  shares,
  intermediateMint: intermediateAmount === "0" ? null : "wYLDS",
  intermediateAmount,
});
const live = (shares: string, tokenValue: string, amount?: string) => ({
  shares,
  tokenValue,
  withdrawableShares: shares,
  parIntermediate: amount
    ? { mint: "wYLDS", amount, tokenValue: amount, withdrawableAmount: amount }
    : undefined,
});
function request(
  kind: "cancelled" | "fulfilled",
  n: number,
  shares: string,
  intermediateAmount: string | null,
  amount: string | null = null
): PositionAccountingEvent {
  return {
    kind,
    before: null,
    at: time(n),
    id: `request-${n}`,
    closedAt: time(n + 2),
    shares,
    amount,
    intermediateMint: intermediateAmount ? "wYLDS" : null,
    intermediateAmount,
  };
}

describe("Earn proportional accounting", () => {
  it("prices a mixed position per withdrawal, including deposits between burns", () => {
    const events = [
      deposit("100", "100"),
      balance("200", 2),
      withdraw("100", "120", 3),
      deposit("100", "130", 4),
      withdraw("80", "120", 5),
    ];
    // 50% of 120 + 75% of 120, then 75% of the remaining 180.
    expect(replayPosition(events.reverse(), live("120", "180"))).toMatchObject({
      period: { deposits: "230", payouts: "150" },
      attribution: {
        sdpShares: "90",
        externalShares: "30",
        sdpTokenValue: "135",
        lifetimeEarned: "55",
      },
    });
  });

  it("carries repeating fractions across partial exits and drains every unit on a full exit", () => {
    const events = [deposit("1", "1"), balance("3", 2), withdraw("1", "1.2", 3)];
    const partial = replayPosition(events, live("2", "3"))?.attribution;
    expect(partial).toMatchObject({
      sdpTokenValue: "1",
      externalTokenValue: "2",
      lifetimeEarned: "0.4",
    });
    if (!partial) throw new Error("Expected attribution");
    expect(addDecimalAmounts(partial.sdpShares, partial.externalShares)).toBe("2");
    expect(replayPosition([...events, withdraw("2", "3", 4)], live("0", "0"))).toMatchObject({
      period: { payouts: "1.4" },
      attribution: { sdpShares: "0", externalShares: "0", lifetimeEarned: "0.4" },
    });
  });

  it("does not infer a price for an outside exit and resumes after a new deposit period", () => {
    const events = [deposit("100", "100"), balance("200", 2), balance("100", 3)];
    const missing = replayPosition(events, live("100", "140"));
    expect(missing?.period.known).toBe(false);
    expect(missing?.attribution).toBeUndefined();
    expect(
      replayPosition([...events, balance("0", 4), deposit("10", "15", 5)], live("10", "14"))
    ).toMatchObject({
      period: { startedAt: time(5), known: true, deposits: "15", payouts: "0" },
      attribution: { sdpTokenValue: "14", lifetimeEarned: null },
    });
  });

  it("reserves at request time and restores the same ownership on a solver cancellation", () => {
    const initial = [deposit("100", "100"), balance("200", 2), deposit("100", "110", 4)];
    expect(
      replayPosition([...initial, request("fulfilled", 3, "100", null, "120")], live("200", "260"))
    ).toMatchObject({
      period: { payouts: "60" },
      attribution: { sdpShares: "150", lifetimeEarned: "45" },
    });
    expect(
      replayPosition([...initial, request("cancelled", 3, "100", null)], live("300", "390"))
    ).toMatchObject({
      period: { payouts: "0" },
      attribution: { sdpShares: "200", lifetimeEarned: "50" },
    });
  });

  it("withholds an inflow of ambiguous timing but accepts a proven later one", () => {
    const movements = [deposit("100", "100"), withdraw("50", "60", 2)];
    const ambiguous = replayPosition(movements, live("150", "180"));
    expect(ambiguous).toMatchObject({ period: { known: false }, observation: { shares: "150" } });
    expect(ambiguous?.attribution).toBeUndefined();
    const history = [...movements, balance("150", 3), balance("50", 4)];
    expect(replayPosition(history, live("50", "60"))?.period.known).toBe(false);
    expect(
      replayPosition([...history, balance("0", 5), deposit("10", "9", 6)], live("10", "10"))
    ).toMatchObject({
      period: { known: true, deposits: "9" },
      attribution: { lifetimeEarned: null },
    });
    expect(replayPosition(movements, live("50", "60"))?.observation).toMatchObject({
      shares: "50",
    });
    expect(replayPosition([...movements, balance("50", 3)], live("150", "180"))).toMatchObject({
      attribution: { sdpShares: "50", externalShares: "100", lifetimeEarned: "20" },
    });
  });

  it("starts a new period after an observed zero even when outside shares arrive first", () => {
    const events = [
      deposit("100", "100"),
      withdraw("50", "60", 2),
      balance("150", 3),
      balance("0", 4),
      { ...deposit("10", "9", 5), before: "100" },
    ];
    expect(replayPosition(events, live("110", "110"))).toMatchObject({
      period: { known: true, deposits: "9", payouts: "0", startedAt: time(5) },
      attribution: { sdpTokenValue: "10", externalTokenValue: "100", lifetimeEarned: null },
    });
  });

  it("combines two proportional exits in one slot without losing later earnings", () => {
    const initial = [deposit("100", "100"), balance("200", 2)];
    const a = { ...withdraw("60", "72", 3), slot: "55" };
    const b = { ...withdraw("40", "48", 4), slot: "55" };
    for (const exits of [
      [a, b],
      [
        { ...b, before: "140" },
        { ...a, before: "200" },
      ],
    ]) {
      expect(replayPosition([...initial, ...exits], live("100", "130"))).toMatchObject({
        period: { known: true, payouts: "60" },
        attribution: { sdpShares: "50", lifetimeEarned: "25" },
      });
    }
  });

  it.each(["10", "100"])("chains a same-slot full exit before a new %s-share deposit", (shares) => {
    const events = [
      deposit("100", "100"),
      { ...deposit(shares, "9", 2), before: "0", slot: "55" },
      { ...withdraw("100", "105", 3), before: "100", slot: "55" },
    ];
    expect(replayPosition(events, live(shares, "10"))).toMatchObject({
      period: { deposits: "9", payouts: "0", startedAt: time(2) },
      attribution: { lifetimeEarned: "6" },
    });
  });

  it("recovers after a burn exceeded known shares and the holding later emptied", () => {
    const events = [deposit("100", "100"), withdraw("150", "160", 2)];
    expect(replayPosition(events, live("50", "60"))).toMatchObject({
      period: { known: false },
      observation: { shares: "50" },
    });
    expect(replayPosition([...events, deposit("10", "9", 3)], live("10", "10"))?.period.known).toBe(
      false
    );
    expect(
      replayPosition(
        [...events, balance("50", 3), balance("0", 4), deposit("10", "9", 5)],
        live("10", "10")
      )
    ).toMatchObject({
      period: { known: true, deposits: "9", payouts: "0" },
      attribution: { sdpTokenValue: "10", lifetimeEarned: null },
    });
  });

  it("combines same-slot deposits without a pre-balance in either order", () => {
    const events = [deposit("9", "9.75", 1), deposit("9", "9.75", 2)].map((event) => ({
      ...event,
      slot: "112",
    }));
    expect(replayPosition(events, live("18", "19.75"))).toMatchObject({
      period: { deposits: "19.5", known: true },
      attribution: { sdpShares: "18", lifetimeEarned: "0.25" },
    });
  });

  it("only orders same-slot deposits when their pre-balances form a chain", () => {
    const later = { ...deposit("100", "120", 1), before: "100", slot: "42" };
    const first = { ...deposit("100", "100", 2), before: "0", slot: "42" };
    expect(replayPosition([later, first], live("200", "240"))).toMatchObject({
      period: { deposits: "220", known: true },
      attribution: { sdpShares: "200", lifetimeEarned: "20" },
    });
    expect(replayPosition([later, { ...first, before: null }], live("200", "240"))).toBeNull();
  });

  it("rounds cumulative proceeds and value only at the deposit mint scale", () => {
    const movements = [deposit("1", "1"), balance("3", 2), withdraw("1", "1", 3)];
    expect(replayAtMintPrecision(movements, live("2", "1"), 6)).toMatchObject({
      period: { payouts: "0.333333" },
      attribution: {
        sdpTokenValue: "0.333333",
        externalTokenValue: "0.666667",
        lifetimeEarned: "-0.333334",
      },
    });
    expect(replayAtMintPrecision(movements, live("2", "1"), 9)?.attribution?.sdpTokenValue).toBe(
      "0.333333333"
    );
  });

  it("preserves amounts beyond the safe integer range", () => {
    const big = "9007199254740993.000001";
    expect(
      replayPosition(
        [deposit(big, big)],
        live("18014398509481986.000002", "18014398509481986.000004")
      )
    ).toMatchObject({ attribution: { sdpShares: big, lifetimeEarned: "0.000001" } });
  });
});

describe("Hastra PRIME and free wYLDS", () => {
  const prime = deposit("80", "100");
  const cancelled = request("cancelled", 2, "80", "100");
  it("excludes unrelated wYLDS from yield both before and after a cancelled par request", () => {
    for (const result of [
      replayPosition([prime], live("80", "100", "25")),
      replayPosition([prime, cancelled], live("0", "0", "125")),
    ]) {
      expect(result?.attribution).toMatchObject({
        sdpTokenValue: "100",
        externalTokenValue: "25",
        externalIntermediateAmount: "25",
        lifetimeEarned: "0",
      });
    }
  });

  it("uses the finalized pre-delegation wYLDS balance even without an earlier refresh", () => {
    const recovery = { ...request("fulfilled", 6, "0", "50", "50"), before: "125" };
    expect(replayPosition([prime, cancelled, recovery], live("0", "0", "75"))).toMatchObject({
      period: { payouts: "40" },
      attribution: {
        sdpIntermediateAmount: "60",
        externalIntermediateAmount: "15",
        lifetimeEarned: "0",
      },
    });
  });

  it("carries the original fraction into wYLDS and across recovery retries", () => {
    const events = [
      prime,
      balance("160", 2),
      request("cancelled", 3, "160", "200"),
      balance("0", 6, "250"),
      request("cancelled", 7, "0", "125"),
      request("fulfilled", 10, "0", "125", "125"),
    ];
    expect(replayPosition(events, live("0", "0", "125"))).toMatchObject({
      period: { payouts: "50" },
      attribution: {
        sdpIntermediateAmount: "50",
        externalIntermediateAmount: "75",
        lifetimeEarned: "0",
      },
    });
  });

  it("excludes an outside-only recovery and refuses a missing or wrong residual", () => {
    expect(
      replayPosition([prime, request("fulfilled", 2, "0", "25", "25")], live("80", "100"))
    ).toMatchObject({ period: { payouts: "0" }, attribution: { lifetimeEarned: "0" } });
    expect(replayPosition([prime, cancelled], live("0", "0", "80"))?.period.known).toBe(false);
    expect(
      replayPosition([prime, cancelled], {
        ...live("0", "0"),
        parIntermediate: {
          mint: "other",
          amount: "100",
          withdrawableAmount: "100",
          tokenValue: "100",
        },
      })
    ).toBeNull();
  });
});
