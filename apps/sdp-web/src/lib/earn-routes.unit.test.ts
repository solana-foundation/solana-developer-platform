import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import {
  EARN_ACTION_PARAMS,
  EARN_MOVEMENT_PARAM,
  EARN_STRATEGY_PARAM,
  earnCancelHref,
  earnMovementRowHref,
  earnStrategyHref,
  earnTabHref,
} from "./earn-routes";

describe("earnTabHref", () => {
  it("opens the default tab with no query", () => {
    expect(earnTabHref("strategies")).toBe("/dashboard/markets/earn");
  });

  it.each(["movements", "customers", "integration"] as const)(
    "names the %s tab in ?tab=",
    (tab) => {
      expect(earnTabHref(tab)).toBe(`/dashboard/markets/earn?tab=${tab}`);
    }
  );

  it("adds the tab's own parameters after the tab, encoded", () => {
    expect(earnTabHref("movements", { [EARN_MOVEMENT_PARAM]: "em_1" })).toBe(
      "/dashboard/markets/earn?tab=movements&transaction=em_1"
    );
    expect(earnTabHref("integration", { [EARN_STRATEGY_PARAM]: "kamino/usdc vault" })).toBe(
      "/dashboard/markets/earn?tab=integration&strategy=kamino%2Fusdc+vault"
    );
  });

  it("keeps a parameter on the default tab without naming the tab", () => {
    expect(earnTabHref("strategies", { [EARN_STRATEGY_PARAM]: "strat_1" })).toBe(
      "/dashboard/markets/earn?strategy=strat_1"
    );
  });
});

describe("earnStrategyHref", () => {
  it("opens the strategy's record under Earn, its id encoded as one segment", () => {
    expect(earnStrategyHref("earn_strategy_1")).toBe("/dashboard/markets/earn/earn_strategy_1");
    expect(earnStrategyHref("kamino/usdc vault")).toBe(
      "/dashboard/markets/earn/kamino%2Fusdc%20vault"
    );
  });

  it("names the action the record opens in its query, encoded", () => {
    expect(earnStrategyHref("strat_1", { [EARN_ACTION_PARAMS.withdraw]: "pos 1" })).toBe(
      "/dashboard/markets/earn/strat_1?withdraw=pos+1"
    );
    expect(earnStrategyHref("strat_1", { [EARN_ACTION_PARAMS.deposit]: "1" })).toBe(
      "/dashboard/markets/earn/strat_1?deposit=1"
    );
    expect(earnStrategyHref("strat_1", {})).toBe("/dashboard/markets/earn/strat_1");
  });
});

describe("earnCancelHref", () => {
  it("opens the withdrawal on its strategy's record, or Strategies once the shelf drops it", () => {
    expect(earnCancelHref("op_1", "strat_1")).toBe("/dashboard/markets/earn/strat_1?cancel=op_1");
    expect(earnCancelHref("op_1", undefined)).toBe("/dashboard/markets/earn?cancel=op_1");
  });
});

describe("earnMovementRowHref", () => {
  it("opens an ended movement SDP recorded at its transaction's page", () => {
    const operation = testEarnOperation({
      resourceRef: { kind: "earn.movement", id: "em_1" },
    });
    expect(earnMovementRowHref(operation)).toBe("/dashboard/activity/em_1");
  });

  it("opens work in flight, or a movement SDP has not recorded, on Earn's Activity", () => {
    const recorded = { kind: "earn.movement", id: "em_1" } as const;
    expect(
      earnMovementRowHref(testEarnOperation({ status: "submitted", resourceRef: recorded }))
    ).toBe("/dashboard/markets/earn?tab=movements&transaction=deposit-1");
    expect(earnMovementRowHref(testEarnOperation())).toBe(
      "/dashboard/markets/earn?tab=movements&transaction=deposit-1"
    );
  });
});
