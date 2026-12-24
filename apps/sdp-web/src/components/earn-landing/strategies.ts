/** Who runs a strategy, what it earns from, and what the page calls it. */
export type Strategy = {
  name: string;
  provider: string;
  /** The dashboard's `rwa` and `defi`, in the page's words. */
  kind: "tokenizedAssets" | "lending";
};

/**
 * Every strategy the page names, in its list and in its pictures. Only ones on the Earn shelf
 * (`@sdp/types/earn-shelf`): the test beside this file looks each one up there.
 */
export const STRATEGIES = {
  hastraPrime: { name: "Hastra PRIME", provider: "Hastra", kind: "tokenizedAssets" },
  primeUsdc: { name: "Liquid PRIME USDC", provider: "Veda", kind: "tokenizedAssets" },
  primeOusd: { name: "Liquid PRIME OUSD", provider: "Veda", kind: "tokenizedAssets" },
  commodityYield: { name: "Institutional Commodity Yield", provider: "Kamino", kind: "lending" },
  steakhouseUsdg: { name: "Steakhouse USDG High Yield", provider: "Kamino", kind: "lending" },
  steakhouseUsdc: { name: "Steakhouse USDC", provider: "Kamino", kind: "lending" },
  sentoraPyusd: { name: "Sentora PYUSD lending", provider: "Kamino", kind: "lending" },
  rockawayxUsdc: { name: "RockawayX RWA USDC", provider: "Kamino", kind: "lending" },
  jupiterUsdt: { name: "Jupiter Lend USDT", provider: "Jupiter", kind: "lending" },
  jupiterUsdc: { name: "Jupiter Lend USDC", provider: "Jupiter", kind: "lending" },
} as const satisfies Record<string, Strategy>;

/** Who runs them, read off the list: a provider whose last strategy goes leaves with it. */
export type Provider = (typeof STRATEGIES)[keyof typeof STRATEGIES]["provider"];

/** The stablecoins they take, in the order the page names them. The same test checks each one. */
export const COINS = ["USDC", "USDT", "USDG", "PYUSD", "OUSD"] as const;

/** All of them in a row, joined as the reader's language joins a list. */
export function listCoins(locale: string): string {
  return new Intl.ListFormat(locale).format(COINS);
}
