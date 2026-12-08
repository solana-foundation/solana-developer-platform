import { describe, expect, it } from "vitest";
import { tableColumnTotals } from "@/test/table-columns";
import { CUSTOMER_WALLET_COLUMNS } from "./embedded-yield-layout";

describe("Customer wallet table columns", () => {
  it("keeps all four columns visible within the table on a phone and desktop", () => {
    expect(tableColumnTotals(CUSTOMER_WALLET_COLUMNS)).toEqual({ phone: 100, wide: 100 });
    for (const column of Object.values(CUSTOMER_WALLET_COLUMNS)) {
      expect(column).not.toContain("hidden");
    }
  });
});
