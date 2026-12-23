import { describe, expect, it } from "vitest";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { isWellKnownUsdStableMint, sumByUnit } from "./earn-unit";

const mint = (symbol: "USDC" | "USDT" | "USDG" | "PYUSD" | "USDY" | "EURC" | "SOL") =>
  requiredWellKnownMint(symbol, "mainnet-beta");

describe("isWellKnownUsdStableMint", () => {
  it.each(["USDC", "USDT", "USDG", "PYUSD"] as const)("counts %s as dollars", (symbol) => {
    expect(isWellKnownUsdStableMint(mint(symbol))).toBe(true);
  });

  it.each(["USDY", "EURC", "SOL"] as const)("keeps %s in its own units", (symbol) => {
    expect(isWellKnownUsdStableMint(mint(symbol))).toBe(false);
  });

  it("goes by the mint, since anyone can name a token USDC", () => {
    expect(isWellKnownUsdStableMint("USDC")).toBe(false);
  });
});

describe("sumByUnit", () => {
  it("adds every USD stablecoin into one dollar total, which leads the other tokens", () => {
    expect(
      sumByUnit([
        { mint: mint("SOL"), value: "2" },
        { mint: mint("USDC"), value: "1.5" },
        { mint: mint("EURC"), value: "4" },
        { mint: mint("USDT"), value: "2.25" },
        { mint: mint("SOL"), value: "0.5" },
      ])
    ).toEqual([
      { unit: "USD", value: "3.75" },
      { unit: { mint: mint("SOL") }, value: "2.5" },
      { unit: { mint: mint("EURC") }, value: "4" },
    ]);
  });

  it.each([null, undefined])("withholds only the unit that has a %s part", (unknown) => {
    expect(
      sumByUnit([
        { mint: mint("USDC"), value: "1.5" },
        { mint: mint("USDG"), value: unknown },
        { mint: mint("SOL"), value: "2" },
      ])
    ).toEqual([
      { unit: "USD", value: undefined },
      { unit: { mint: mint("SOL") }, value: "2" },
    ]);
  });

  it("nets signed amounts", () => {
    expect(
      sumByUnit([
        { mint: mint("USDC"), value: "1.5" },
        { mint: mint("USDT"), value: "-4" },
      ])
    ).toEqual([{ unit: "USD", value: "-2.5" }]);
  });

  it("totals nothing for no amounts", () => {
    expect(sumByUnit([])).toEqual([]);
  });
});
