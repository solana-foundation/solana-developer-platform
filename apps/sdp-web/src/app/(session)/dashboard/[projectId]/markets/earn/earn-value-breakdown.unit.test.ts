import { describe, expect, it } from "vitest";
import { earnValueBreakdown } from "./earn-value-breakdown";

describe("Earn value breakdown", () => {
  it("groups beyond four strategies and accounts for 100% of readable value", () => {
    const { slices, withoutSlice } = earnValueBreakdown([
      ...["50.10", "20.05", "10.51", "9", "2", "1.03"].map((value, index) => ({
        id: String(index),
        name: `Vault ${index}`,
        value,
      })),
      { id: "unread", name: "Unread vault", value: undefined },
    ]);

    expect(slices).toHaveLength(5);
    expect(slices.at(-1)).toMatchObject({ other: true, value: "3.03", end: 1 });
    expect(slices.reduce((sum, slice) => sum + slice.tenths, 0)).toBe(1000);
    expect(withoutSlice.map((row) => row.id)).toEqual(["unread"]);
  });

  it("distributes rounding without losing part of the readable share", () => {
    const { slices } = earnValueBreakdown(
      ["a", "b", "c"].map((id) => ({ id, name: id, value: "1" }))
    );
    expect(slices.map((slice) => slice.tenths)).toEqual([334, 333, 333]);
  });

  it("draws no slice when nothing has positive readable value", () => {
    const { slices, withoutSlice } = earnValueBreakdown([
      { id: "unread", name: "Unread", value: undefined },
      { id: "zero", name: "Zero", value: "0" },
      { id: "invalid", name: "Invalid", value: "unreadable" },
    ]);
    expect(slices).toEqual([]);
    expect(withoutSlice.map((row) => row.id)).toEqual(["unread", "zero", "invalid"]);
  });
});
