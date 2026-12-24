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
    expect(bpsToPercentText(bps)).toBe(text);
    expect(percentTextToBps(text)).toBe(bps);
  });

  it.each([
    ["0.5%", 50],
    [" 0.5 % ", 50],
    [".5", 50],
    ["5.", 500],
    ["0", 0],
    ["005", 500],
  ])("reads %j as %i bps", (text, bps) => {
    expect(percentTextToBps(text)).toBe(bps);
  });

  it.each(["", ".", "%", "0.005", "1e2", "-1", "1,5", "abc", "1000"])(
    "reads %j as no tolerance",
    (text) => {
      expect(percentTextToBps(text)).toBeUndefined();
    }
  );

  it("opens on a preset when the tolerance is one, else on Custom holding it", () => {
    expect(earnSlippageChoice(50, EARN_SLIPPAGE_PRESETS_BPS)).toEqual({ kind: "preset", bps: 50 });
    expect(earnSlippageChoice(2, EARN_SLIPPAGE_PRESETS_BPS)).toEqual({
      kind: "custom",
      text: "0.02",
    });
  });

  it("allows the API's whole range, both ends included, and nothing outside it", () => {
    // Both pinned to their literal values: a bump to the shared cap is an
    // API-visible change (the intents schema enforces it), so it must move
    // this pin deliberately instead of drifting through.
    expect(EARN_SWAP_MAX_SLIPPAGE_BPS).toBe(500);
    expect(EARN_SLIPPAGE_RANGE_BPS).toEqual({ min: 0, max: 500 });
    const range = EARN_SLIPPAGE_RANGE_BPS;
    expect(earnSlippageBps({ kind: "custom", text: "0" }, range)).toBe(0);
    expect(earnSlippageBps({ kind: "custom", text: "5" }, range)).toBe(500);
    expect(earnSlippageBps({ kind: "custom", text: "5.01" }, range)).toBeUndefined();
    expect(earnSlippageBps({ kind: "custom", text: "" }, range)).toBeUndefined();
    expect(earnSlippageBps({ kind: "preset", bps: 100 }, range)).toBe(100);
    expect(earnSlippageBps({ kind: "preset", bps: 100 }, { min: 0, max: 50 })).toBeUndefined();
  });
});
