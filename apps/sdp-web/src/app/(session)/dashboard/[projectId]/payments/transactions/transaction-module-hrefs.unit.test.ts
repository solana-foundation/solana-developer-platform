import { describe, expect, it } from "vitest";
import { TRANSACTION_MODULE_HREFS } from "./transaction-module-hrefs";

describe("TRANSACTION_MODULE_HREFS", () => {
  // An Earn transaction's id is its movement's, which the Activity tab scrolls into view.
  it("opens an Earn transaction on the Activity tab with its movement named", () => {
    expect(TRANSACTION_MODULE_HREFS.earn("em_1")).toBe(
      "/dashboard/markets/earn?tab=movements&transaction=em_1"
    );
  });
});
