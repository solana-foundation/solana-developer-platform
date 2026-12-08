import { describe, expect, it } from "vitest";
import { earnValueBreakdown } from "./earn-value-breakdown";

describe("Earn value breakdown", () => {
  it("groups beyond four strategies and accounts for 100% of readable value", () => {
    const { slices, total, withoutSlice } = earnValueBreakdown([
      ...["50.10", "20.05", "10.51", "9", "2", "1.03"].map((value, index) => ({
        id: String(index),
        name: `Vault ${index}`,
        value,
      })),
      // In another currency: listed without a slice, and outside the total.
      { id: "euro", name: "Euro vault", value: undefined, absent: "4.00 EURC" },
    ]);

    expect(slices).toHaveLength(5);
    expect(slices.slice(0, 4).map((slice) => slice.grouped)).toEqual([0, 0, 0, 0]);
    expect(slices.at(-1)).toMatchObject({ grouped: 2, value: "3.03", end: 1 });
    expect(total).toBe("92.69");
    expect(slices.reduce((sum, slice) => sum + slice.tenths, 0)).toBe(1000);
    expect(withoutSlice.map((row) => row.id)).toEqual(["euro"]);
  });

  it("draws no share of a total it cannot read", () => {
    const { slices, total, withoutSlice } = earnValueBreakdown([
      { id: "a", name: "A", value: "3", absent: "3.00 USDC" },
      { id: "b", name: "B", value: "1", absent: "1.00 USDC" },
      { id: "unread", name: "Unread vault", value: undefined, unread: true },
    ]);

    // A's 75% of what was read is not 75% of what is held, so every item states its amount.
    expect(slices).toEqual([]);
    expect(total).toBeUndefined();
    expect(withoutSlice.map((row) => row.id)).toEqual(["a", "b", "unread"]);
  });

  it("distributes rounding without losing part of the readable share", () => {
    const { slices } = earnValueBreakdown(
      ["a", "b", "c"].map((id) => ({ id, name: id, value: "1" }))
    );
    expect(slices.map((slice) => slice.tenths)).toEqual([334, 333, 333]);
  });

  it("draws no slice when nothing has positive readable value", () => {
    const { slices, total, withoutSlice } = earnValueBreakdown([
      { id: "unread", name: "Unread", value: undefined },
      { id: "zero", name: "Zero", value: "0" },
      { id: "invalid", name: "Invalid", value: "unreadable" },
    ]);
    expect(slices).toEqual([]);
    expect(total).toBeUndefined();
    expect(withoutSlice.map((row) => row.id)).toEqual(["unread", "zero", "invalid"]);
  });
});
