import { isOnEarnShelf } from "@sdp/types/earn-shelf";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { expect, it } from "vitest";
import type { STRATEGIES } from "./strategies";

/** Where each strategy stands on the shelf, which knows it by its vault or its mint, not its name. */
const SHELF: Record<keyof typeof STRATEGIES, [EarnProviderId, string]> = {
  hastraPrime: ["hastra", "3b8X44fLF9ooXaUm3hhSgjpmVs6rZZ3pPoGnGahc3Uu7"],
  primeUsdc: ["veda", "DGeRAzJtHf3uCtTYq1juFdZA4WdmRGVaq68HYJmFVP86"],
  primeOusd: ["veda", "r5Np3scE8udYksx7SCJnsaBQ9nA4i82PMyFh7Y6kfqC"],
  commodityYield: ["kamino", "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6"],
  steakhouseUsdg: ["kamino", "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5"],
  steakhouseUsdc: ["kamino", "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E"],
  sentoraPyusd: ["kamino", "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK"],
  rockawayxUsdc: ["kamino", "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP"],
  jupiterUsdt: ["jupiter_lend", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"],
  jupiterUsdc: ["jupiter_lend", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
};

it.each(Object.entries(SHELF))("%s is on the Earn shelf", (_, [provider, providerReference]) => {
  expect(isOnEarnShelf({ hostCluster: "mainnet-beta", provider, providerReference })).toBe(true);
});
