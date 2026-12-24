import { describe, expect, it } from "vitest";
import { tableColumnShares, tableColumnTotals } from "@/test/table-columns";
import {
  HOLDINGS_MOVEMENT_COLUMNS,
  HOLDINGS_POSITION_COLUMNS,
  HOLDINGS_STRATEGY_COLUMNS,
} from "./holdings-layout";

const TABLES = [
  ["positions", HOLDINGS_POSITION_COLUMNS],
  ["strategies", HOLDINGS_STRATEGY_COLUMNS],
] as const;

describe("Holdings table columns", () => {
  it.each(TABLES)("fill the %s table exactly on a phone and from @2xl", (_name, columns) => {
    expect(tableColumnTotals(columns)).toEqual({ phone: 100, wide: 100 });
  });

  it("fill the movements table exactly at each width its columns change", () => {
    const columns = Object.values(HOLDINGS_MOVEMENT_COLUMNS);
    const widest = columns.map((column) => Number(/@4xl:w-\[([\d.]+)%\]/.exec(column)?.[1]));
    expect(tableColumnTotals(HOLDINGS_MOVEMENT_COLUMNS)).toEqual({ phone: 100, wide: 100 });
    expect(widest.reduce((sum, share) => sum + share, 0)).toBe(100);
  });

  it.each(TABLES)("keeps the %s table's row actions on a phone", (_name, columns) => {
    expect(columns.actions).not.toContain("hidden");
    expect(tableColumnShares(columns.actions).phone).toBeGreaterThan(0);
  });
});
