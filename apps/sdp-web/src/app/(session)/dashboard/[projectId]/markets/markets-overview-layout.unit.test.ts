import { describe, expect, it } from "vitest";
import { tableColumnTotals } from "@/test/table-columns";
import { MARKETS_MOVEMENT_COLUMNS, marketsOverviewTiles } from "./markets-overview-layout";

describe("MARKETS_MOVEMENT_COLUMNS", () => {
  it("fill Recent activity exactly on a phone and from @2xl", () => {
    expect(tableColumnTotals(MARKETS_MOVEMENT_COLUMNS)).toEqual({ phone: 100, wide: 100 });
  });
});

describe("marketsOverviewTiles", () => {
  it("draws four tiles with DvP and omits the trade action without it", () => {
    expect(marketsOverviewTiles({ earn: true, dvp: true, canWrite: true, zero: false })).toEqual([
      "deposit",
      "newTrade",
      "offerYield",
      "withdraw",
    ]);
    expect(marketsOverviewTiles({ earn: true, dvp: false, canWrite: true, zero: false })).toEqual([
      "deposit",
      "offerYield",
      "withdraw",
    ]);
  });

  it("drops deposit and withdraw with nothing at work, and every write for a member", () => {
    expect(marketsOverviewTiles({ earn: true, dvp: true, canWrite: true, zero: true })).toEqual([
      "newTrade",
      "offerYield",
    ]);
    expect(marketsOverviewTiles({ earn: true, dvp: true, canWrite: false, zero: false })).toEqual([
      "offerYield",
    ]);
  });

  it("gives a project without Earn DvP's own tiles", () => {
    expect(marketsOverviewTiles({ earn: false, dvp: true, canWrite: true, zero: false })).toEqual([
      "trades",
      "newTrade",
    ]);
    expect(marketsOverviewTiles({ earn: false, dvp: false, canWrite: true, zero: false })).toEqual(
      []
    );
  });
});
