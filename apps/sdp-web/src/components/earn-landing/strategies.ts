import { hastraDeployment } from "@sdp/types/hastra-programs";
import type { EarnProviderId } from "@sdp/types/provider-access";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { wellKnownMint } from "@sdp/types/well-known-tokens";

/** The stablecoins the strategies take, in the order the page names them. */
export const COINS = ["USDC", "USDT", "USDG", "PYUSD", "OUSD"] as const;

export type Coin = (typeof COINS)[number];

/** A strategy as the page shows it, and as the Earn shelf (`@sdp/types/earn-shelf`) lists it. */
type Strategy = {
  name: string;
  provider: EarnProviderId;
  /** What the shelf knows it by: its vault or its mint on mainnet. */
  reference: string | undefined;
  coin: Coin;
  /** The dashboard's `rwa` and `defi`, in the page's words. */
  kind: "tokenizedAssets" | "lending";
};

function vedaVault(coin: Coin) {
  const vault = VEDA_MAINNET_VAULTS.find(({ assetSymbol }) => assetSymbol === coin);
  return { provider: "veda", reference: vault?.vaultStateAddress, coin } as const;
}

function jupiterMarket(coin: Coin) {
  const reference = wellKnownMint(coin, "mainnet-beta");
  return { provider: "jupiter_lend", reference, coin } as const;
}

/**
 * Every strategy the page names, in its list and in its pictures. Only ones on the Earn shelf: the
 * test beside this file looks each one up there. Server code only, since it brings the providers'
 * tables along: a client component takes what it shows as a prop.
 */
export const STRATEGIES = {
  hastraPrime: {
    name: "Hastra PRIME",
    provider: "hastra",
    reference: hastraDeployment("mainnet-beta")?.primeMint,
    coin: "USDC",
    kind: "tokenizedAssets",
  },
  primeUsdc: { name: "Liquid PRIME USDC", ...vedaVault("USDC"), kind: "tokenizedAssets" },
  primeOusd: { name: "Liquid PRIME OUSD", ...vedaVault("OUSD"), kind: "tokenizedAssets" },
  commodityYield: {
    name: "Institutional Commodity Yield",
    provider: "kamino",
    reference: "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6",
    coin: "USDC",
    kind: "lending",
  },
  steakhouseUsdg: {
    name: "Steakhouse USDG High Yield",
    provider: "kamino",
    reference: "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5",
    coin: "USDG",
    kind: "lending",
  },
  steakhouseUsdc: {
    name: "Steakhouse USDC",
    provider: "kamino",
    reference: "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
    coin: "USDC",
    kind: "lending",
  },
  sentoraPyusd: {
    name: "Sentora PYUSD lending",
    provider: "kamino",
    reference: "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK",
    coin: "PYUSD",
    kind: "lending",
  },
  rockawayxUsdc: {
    name: "RockawayX RWA USDC",
    provider: "kamino",
    reference: "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP",
    coin: "USDC",
    kind: "lending",
  },
  jupiterUsdt: { name: "Jupiter Lend USDT", ...jupiterMarket("USDT"), kind: "lending" },
  jupiterUsdc: { name: "Jupiter Lend USDC", ...jupiterMarket("USDC"), kind: "lending" },
} as const satisfies Record<string, Strategy>;

/**
 * What the page calls each provider, in the order it lists them. The type holds it to the providers
 * of the strategies above: one whose last strategy goes leaves with it.
 */
export const PROVIDERS = {
  kamino: "Kamino",
  jupiter_lend: "Jupiter",
  veda: "Veda",
  hastra: "Hastra",
} as const satisfies Record<(typeof STRATEGIES)[keyof typeof STRATEGIES]["provider"], string>;

export type ProviderName = (typeof PROVIDERS)[keyof typeof PROVIDERS];

/** The stablecoins in a row, joined as the reader's language joins a list. */
export function listCoins(locale: string): string {
  return new Intl.ListFormat(locale).format(COINS);
}

/** The providers' names in a row, joined the same way. */
export function listProviders(locale: string): string {
  return new Intl.ListFormat(locale).format(Object.values(PROVIDERS));
}
