import { describe, expect, it } from "vitest";
import {
  customerDayParams,
  customerPeriodQuery,
  customerPresetParams,
  readCustomerPeriod,
} from "./customer-totals-period";

/** Already Dec 23 in Tokyo, still Dec 22 in UTC. */
const NOW = Date.parse("2026-12-22T23:30:00.000Z");
const LAST_30_DAYS = { preset: "30d", from: "2026-11-23", to: "2026-12-22" };

describe("readCustomerPeriod", () => {
  it("covers the last 30 UTC days, today included, when the URL names no period", () => {
    expect(readCustomerPeriod(null, null, NOW)).toEqual(LAST_30_DAYS);
  });

  it.each([
    ["90d", { preset: "90d", from: "2026-09-24", to: "2026-12-22" }],
    ["all", { preset: "all", from: "", to: "" }],
  ])("reads %s as a preset", (from, period) => {
    expect(readCustomerPeriod(from, null, NOW)).toEqual(period);
  });

  it.each([
    ["2026-12-01", "2026-12-05", { preset: "custom", from: "2026-12-01", to: "2026-12-05" }],
    ["2026-12-01", "2026-12-01", { preset: "custom", from: "2026-12-01", to: "2026-12-01" }],
    ["2026-12-01", null, { preset: "custom", from: "2026-12-01", to: "" }],
    [null, "2026-12-05", { preset: "custom", from: "", to: "2026-12-05" }],
  ])("reads the days %s to %s", (from, to, period) => {
    expect(readCustomerPeriod(from, to, NOW)).toEqual(period);
  });

  it.each([
    ["0000-01-01", null],
    [null, "0000-12-31"],
    ["2026-02-30", null],
    ["yesterday", "2026-12-05"],
    ["2026-12-01", "soon"],
    ["2026-12-05", "2026-12-01"],
  ])("falls back to the last 30 days for %s to %s", (from, to) => {
    expect(readCustomerPeriod(from, to, NOW)).toEqual(LAST_30_DAYS);
  });
});

it("leaves a preset's end open, so a slow clock never cuts off today", () => {
  const query = (from: string | null, to: string | null) =>
    customerPeriodQuery(readCustomerPeriod(from, to, NOW));
  expect(query(null, null)).toEqual({ from: "2026-11-23" });
  expect(query("90d", null)).toEqual({ from: "2026-09-24" });
  expect(query("all", null)).toEqual({});
  expect(query("2026-12-01", "2026-12-05")).toEqual({ from: "2026-12-01", to: "2026-12-05" });
  expect(query(null, "2026-12-05")).toEqual({ to: "2026-12-05" });
});

it("writes a preset by name and the default as no params", () => {
  expect(customerPresetParams("30d")).toEqual({ from: null, to: null });
  expect(customerPresetParams("90d")).toEqual({ from: "90d", to: null });
  expect(customerPresetParams("all")).toEqual({ from: "all", to: null });
});

describe("customerDayParams", () => {
  const last30Days = readCustomerPeriod(null, null, NOW);
  const allTime = readCustomerPeriod("all", null, NOW);

  it("keeps the other day the fields show", () => {
    expect(customerDayParams(last30Days, "from", "2026-12-01")).toEqual({
      from: "2026-12-01",
      to: "2026-12-22",
    });
    expect(customerDayParams(allTime, "to", "2026-12-01")).toEqual({ from: "", to: "2026-12-01" });
  });

  it("moves both days when one passes the other", () => {
    expect(customerDayParams(last30Days, "to", "2026-11-01")).toEqual({
      from: "2026-11-01",
      to: "2026-11-01",
    });
    expect(customerDayParams(last30Days, "from", "2026-12-24")).toEqual({
      from: "2026-12-24",
      to: "2026-12-24",
    });
  });

  it("is all time once both days are cleared", () => {
    const untilToday = readCustomerPeriod(null, "2026-12-22", NOW);
    expect(customerDayParams(untilToday, "to", "")).toEqual(customerPresetParams("all"));
  });
});
