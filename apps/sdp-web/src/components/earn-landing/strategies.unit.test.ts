import { isOnEarnShelf } from "@sdp/types/earn-shelf";
import { hastraDeployment } from "@sdp/types/hastra-programs";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { expect, it } from "vitest";
import { COINS, type STRATEGIES } from "./strategies";

type OnShelf = [
  provider: EarnProviderId,
  reference: string | undefined,
  coin: (typeof COINS)[number],
];

function vedaVault(coin: "USDC" | "OUSD"): OnShelf {
  const vault = VEDA_MAINNET_VAULTS.find(({ assetSymbol }) => assetSymbol === coin);
  return ["veda", vault?.vaultStateAddress, coin];
}

function jupiterMarket(coin: "USDC" | "USDT"): OnShelf {
  return ["jupiter_lend", wellKnownMint(coin, "mainnet-beta"), coin];
}

/**
 * Where each strategy stands on the shelf, which knows it by its vault or its mint, not its name,
 * and the stablecoin it takes.
 */
const SHELF: Record<keyof typeof STRATEGIES, OnShelf> = {
  hastraPrime: ["hastra", hastraDeployment("mainnet-beta")?.primeMint, "USDC"],
  primeUsdc: vedaVault("USDC"),
  primeOusd: vedaVault("OUSD"),
  commodityYield: ["kamino", "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6", "USDC"],
  steakhouseUsdg: ["kamino", "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5", "USDG"],
  steakhouseUsdc: ["kamino", "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E", "USDC"],
  sentoraPyusd: ["kamino", "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK", "PYUSD"],
  rockawayxUsdc: ["kamino", "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP", "USDC"],
  jupiterUsdt: jupiterMarket("USDT"),
  jupiterUsdc: jupiterMarket("USDC"),
};

it.each(Object.entries(SHELF))("%s is on the Earn shelf", (_, [provider, reference = ""]) => {
  const strategy = { hostCluster: "mainnet-beta", provider, providerReference: reference } as const;
  expect(isOnEarnShelf(strategy)).toBe(true);
});

it("names the stablecoins those strategies take, and no other", () => {
  expect(new Set(COINS)).toEqual(new Set(Object.values(SHELF).map(([, , coin]) => coin)));
});
