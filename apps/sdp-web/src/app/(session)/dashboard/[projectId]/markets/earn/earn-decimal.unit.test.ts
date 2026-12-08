import { describe, expect, it } from "vitest";
import {
  compareUnsignedDecimals,
  sumDecimalStrings,
  sumSignedDecimalStrings,
} from "./earn-decimal";

describe("Earn unsigned decimal utilities", () => {
  it("compares equivalent and arbitrary-magnitude decimals exactly", () => {
    expect(compareUnsignedDecimals("9007199254740993.000001", "9007199254740993")).toBe(1);
    expect(compareUnsignedDecimals("9007199254740993", "9007199254740993.000001")).toBe(-1);
    expect(compareUnsignedDecimals("00012.3400", "12.34")).toBe(0);
    expect(compareUnsignedDecimals("0", "0.000000")).toBe(0);
  });

  it("answers undefined instead of throwing when a side is not a decimal", () => {
    // The shared `compareDecimalAmounts` throws here. Money surfaces read these
    // strings during render, so an unparseable provider figure must disable an
    // affordance, never crash the modal (ADR 0002).
    expect(compareUnsignedDecimals("1", "not-a-decimal")).toBeUndefined();
    expect(compareUnsignedDecimals("not-a-decimal", "1")).toBeUndefined();
    expect(compareUnsignedDecimals("", "1")).toBeUndefined();
  });

  it("sums at the widest scale and refuses a malformed or empty list", () => {
    expect(sumDecimalStrings(["9007199254740993.5", "0.25", "1"])).toBe("9007199254740994.75");
    expect(sumDecimalStrings(["1", "1,5"])).toBeUndefined();
    expect(sumDecimalStrings([])).toBeUndefined();
    expect(sumDecimalStrings(["1", "-0.5"])).toBeUndefined();
  });

  it("sums signed figures exactly, keeping the total's sign", () => {
    expect(sumSignedDecimalStrings(["10", "-2.345", "0.005"])).toBe("7.66");
    expect(sumSignedDecimalStrings(["1.5", "-4"])).toBe("-2.5");
    expect(sumSignedDecimalStrings(["-", "1"])).toBeUndefined();
    expect(sumSignedDecimalStrings([])).toBeUndefined();
  });
});
