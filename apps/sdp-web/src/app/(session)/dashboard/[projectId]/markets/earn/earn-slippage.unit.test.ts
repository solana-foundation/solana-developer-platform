import { EARN_SWAP_MAX_SLIPPAGE_BPS } from "@sdp/types/earn";
import { describe, expect, it } from "vitest";
import {
  bpsToPercentText,
  EARN_SLIPPAGE_PRESETS_BPS,
  EARN_SLIPPAGE_RANGE_BPS,
  earnSlippageBps,
  earnSlippageChoice,
  percentTextToBps,
} from "./earn-slippage";

describe("Earn slippage tolerance", () => {
  it.each([
    [2, "0.02"],
    [5, "0.05"],
    [10, "0.1"],
    [50, "0.5"],
    [100, "1"],
    [250, "2.5"],
    [500, "5"],
  ])("writes %i bps as %s percent", (bps, text) => {
    expect(bpsToPercentText(bps, "en")).toBe(text);
    expect(percentTextToBps(text, "en")).toBe(bps);
  });

  it.each([
    ["0.5%", 50],
    [" 0.5 % ", 50],
    [".5", 50],
    ["5.", 500],
    ["0", 0],
    ["005", 500],
  ])("reads %j as %i bps", (text, bps) => {
    expect(percentTextToBps(text, "en")).toBe(bps);
  });

  it.each(["", ".", "%", "0.005", "1e2", "-1", "1,5", "abc", "1000"])(
    "reads %j as no tolerance",
    (text) => {
      expect(percentTextToBps(text, "en")).toBeUndefined();
    }
  );

  it("reads and writes a decimal comma where the viewer's language has one", () => {
    expect([2, 50, 100, 250].map((bps) => bpsToPercentText(bps, "es"))).toEqual([
      "0,02",
      "0,5",
      "1",
      "2,5",
    ]);
    expect(
      ["0,02", "0,5 %", "2.5", "0,005", "1.000"].map((text) => percentTextToBps(text, "es"))
    ).toEqual([2, 50, 250, undefined, undefined]);
  });

  it("opens on a preset when the tolerance is one, else on Custom holding it", () => {
    expect(earnSlippageChoice(50, EARN_SLIPPAGE_PRESETS_BPS, "en")).toEqual({
      kind: "preset",
      bps: 50,
    });
    expect(earnSlippageChoice(2, EARN_SLIPPAGE_PRESETS_BPS, "en")).toEqual({
      kind: "custom",
      text: "0.02",
    });
  });

  it("allows the API's whole range, both ends included, and nothing outside it", () => {
    expect(EARN_SLIPPAGE_RANGE_BPS).toEqual({ min: 0, max: EARN_SWAP_MAX_SLIPPAGE_BPS });
    const range = EARN_SLIPPAGE_RANGE_BPS;
    expect(earnSlippageBps({ kind: "custom", text: "0" }, range, "en")).toBe(0);
    expect(earnSlippageBps({ kind: "custom", text: "5" }, range, "en")).toBe(500);
    expect(earnSlippageBps({ kind: "custom", text: "5.01" }, range, "en")).toBeUndefined();
    expect(earnSlippageBps({ kind: "custom", text: "" }, range, "en")).toBeUndefined();
    expect(earnSlippageBps({ kind: "preset", bps: 100 }, range, "en")).toBe(100);
    expect(
      earnSlippageBps({ kind: "preset", bps: 100 }, { min: 0, max: 50 }, "en")
    ).toBeUndefined();
  });
});
