import { describe, expect, it } from "vitest";
import { tableColumnShares, tableColumnTotals } from "@/test/table-columns";
import { HOLDINGS_POSITION_COLUMNS, HOLDINGS_STRATEGY_COLUMNS } from "./holdings-layout";

const TABLES = [
  ["positions", HOLDINGS_POSITION_COLUMNS],
  ["strategies", HOLDINGS_STRATEGY_COLUMNS],
] as const;

describe("Holdings table columns", () => {
  it.each(TABLES)("fill the %s table exactly on a phone and from @2xl", (_name, columns) => {
    expect(tableColumnTotals(columns)).toEqual({ phone: 100, wide: 100 });
  });

  it.each(TABLES)("keeps the %s table's row actions on a phone", (_name, columns) => {
    expect(columns.actions).not.toContain("hidden");
    expect(tableColumnShares(columns.actions).phone).toBeGreaterThan(0);
  });
});
