import { describe, expect, it } from "vitest";
import { marketsOverviewTiles } from "./markets-overview-layout";

describe("marketsOverviewTiles", () => {
  it("offers the design's four with DvP on, and names no trade with it off", () => {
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
