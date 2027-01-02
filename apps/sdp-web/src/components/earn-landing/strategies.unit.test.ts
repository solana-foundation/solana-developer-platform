import { isOnEarnShelf } from "@sdp/types/earn-shelf";
import { expect, it } from "vitest";
import { COINS, STRATEGIES } from "./strategies";

const strategies = Object.values(STRATEGIES);

it.each(strategies)("$name is on the Earn shelf", ({ provider, reference = "" }) => {
  const strategy = { hostCluster: "mainnet-beta", provider, providerReference: reference } as const;
  expect(isOnEarnShelf(strategy)).toBe(true);
});

it("names the stablecoins those strategies take, and no other", () => {
  expect(new Set(COINS)).toEqual(new Set(strategies.map(({ coin }) => coin)));
});
