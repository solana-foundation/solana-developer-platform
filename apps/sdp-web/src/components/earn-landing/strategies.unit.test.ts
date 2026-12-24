import { isOnEarnShelf } from "@sdp/types/earn-shelf";
import { hastraDeployment } from "@sdp/types/hastra-programs";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { expect, it } from "vitest";
import type { STRATEGIES } from "./strategies";

const vedaVault = (asset: "USDC" | "OUSD") =>
  VEDA_MAINNET_VAULTS.find((vault) => vault.assetSymbol === asset)?.vaultStateAddress;

/** Where each strategy stands on the shelf, which knows it by its vault or its mint, not its name. */
const SHELF: Record<keyof typeof STRATEGIES, [EarnProviderId, string | undefined]> = {
  hastraPrime: ["hastra", hastraDeployment("mainnet-beta")?.primeMint],
  primeUsdc: ["veda", vedaVault("USDC")],
  primeOusd: ["veda", vedaVault("OUSD")],
  commodityYield: ["kamino", "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6"],
  steakhouseUsdg: ["kamino", "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5"],
  steakhouseUsdc: ["kamino", "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E"],
  sentoraPyusd: ["kamino", "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK"],
  rockawayxUsdc: ["kamino", "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP"],
  jupiterUsdt: ["jupiter_lend", wellKnownMint("USDT", "mainnet-beta")],
  jupiterUsdc: ["jupiter_lend", wellKnownMint("USDC", "mainnet-beta")],
};

it.each(Object.entries(SHELF))("%s is on the Earn shelf", (_, [provider, reference = ""]) => {
  const strategy = { hostCluster: "mainnet-beta", provider, providerReference: reference } as const;
  expect(isOnEarnShelf(strategy)).toBe(true);
});
