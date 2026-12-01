import type { EarnVaultComposition } from "@sdp/types/earn-composition";
import { describe, expect, it } from "vitest";
import {
  strategyCompositionRows,
  strategyHoldingName,
  strategyHoldingsByWeight,
} from "./strategy-composition";

function payload(actualPcts: string[], unallocatedPct: string): EarnVaultComposition {
  return {
    asOf: "2026-11-30T17:53:52.895Z",
    allocations: actualPcts.map((actualPct, index) => ({
      reserve: `reserve-${index}`,
      marketName: `Market ${index}`,
      actualPct,
    })),
    unallocated: { pct: unallocatedPct },
  };
}

describe("strategyHoldingsByWeight", () => {
  it("orders holdings heaviest first", () => {
    const rows = strategyHoldingsByWeight(payload(["10", "60", "30"], "0").allocations);
    expect(rows.map((row) => row.marketName)).toEqual(["Market 1", "Market 2", "Market 0"]);
  });

  it("sorts unreadable weights last, preserving provider order among them", () => {
    const rows = strategyHoldingsByWeight(
      payload(["n/a", "60", "also-n/a", "10"], "0").allocations
    );
    expect(rows.map((row) => row.marketName)).toEqual([
      "Market 1",
      "Market 3",
      "Market 0",
      "Market 2",
    ]);
  });

  it("keeps equal weights in provider order and never reorders the input", () => {
    const allocations = payload(["50", "50", "70"], "0").allocations;
    const rows = strategyHoldingsByWeight(allocations);
    expect(rows.map((row) => row.marketName)).toEqual(["Market 2", "Market 0", "Market 1"]);
    expect(allocations.map((row) => row.marketName)).toEqual(["Market 0", "Market 1", "Market 2"]);
  });
});

describe("strategyCompositionRows", () => {
  it("lists holdings heaviest first and the unallocated share last", () => {
    expect(strategyCompositionRows(payload(["10", "60"], "30"))).toEqual([
      { kind: "holding", reserve: "reserve-1", marketName: "Market 1", pct: "60" },
      { kind: "holding", reserve: "reserve-0", marketName: "Market 0", pct: "10" },
      { kind: "unallocated", pct: "30" },
    ]);
  });

  it("drops exactly-zero weights in any spelling, but keeps an unreadable one", () => {
    expect(strategyCompositionRows(payload(["0", "0.000", "n/a", "40"], "0.00"))).toEqual([
      { kind: "holding", reserve: "reserve-3", marketName: "Market 3", pct: "40" },
      { kind: "holding", reserve: "reserve-2", marketName: "Market 2", pct: "n/a" },
    ]);
  });

  it("returns nothing for a snapshot that names no capital", () => {
    expect(strategyCompositionRows(payload(["0"], "0"))).toEqual([]);
  });

  it("keeps a live sliver of unallocated capital", () => {
    expect(strategyCompositionRows(payload([], "0.06"))).toEqual([
      { kind: "unallocated", pct: "0.06" },
    ]);
  });
});

describe("strategyHoldingName", () => {
  it("shortens an address the provider reports as a name", () => {
    expect(strategyHoldingName("Dwg1aeZFYtsyMEkoyJn2ak8oPqaXMWd1uui6FBkM1872")).toBe("Dwg1ae…1872");
  });

  it("keeps a real name whole, however long", () => {
    const name = "A deliberately long lending market name that must wrap";
    expect(strategyHoldingName(name)).toBe(name);
  });
});
