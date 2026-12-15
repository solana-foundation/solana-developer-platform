import type { EarnProviderId } from "@sdp/types/provider-access";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";

/** A shelf strategy's mark, bundled under `public/token-logos/earn/`. */
export interface EarnStrategyLogo {
  provider: EarnProviderId;
  cluster: SolanaCluster;
  /** The strategy's `EARN_SHELF` reference, which the unit test pins it to. */
  providerReference: string;
  /** The receipt token the strategy mints. Logos resolve through this, never a symbol. */
  shareMint: string;
  src: string;
}

// Kamino publishes every kVault share token's image in its token metadata
// (`api.kamino.finance/kvault-tokens/<shareMint>/metadata`); most point at the
// shared kVault mark, Institutional Commodity Yield at its own. Jupiter Lend's
// marks are the icons Jupiter's token list publishes for jlUSDC and jlUSDT.
// Veda's PRIME share tokens publish none, so they keep their monogram.
const KAMINO_KVAULT = "/token-logos/earn/kamino-kvault.svg";

/**
 * Marks for the strategies `EARN_SHELF` surfaces, keyed by provider and share mint. A strategy
 * that leaves the shelf leaves this list too (the unit test fails until it does).
 */
export const EARN_STRATEGY_LOGOS: readonly EarnStrategyLogo[] = [
  {
    // Steakhouse High Yield USDG
    provider: "kamino",
    cluster: "mainnet-beta",
    providerReference: "BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5",
    shareMint: "4hKmkq2SkthLPceEBJXpyvH9m9PvNpFwasoB8mZgJ6rE",
    src: KAMINO_KVAULT,
  },
  {
    // Steakhouse USDC
    provider: "kamino",
    cluster: "mainnet-beta",
    providerReference: "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
    shareMint: "7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS",
    src: KAMINO_KVAULT,
  },
  {
    // Kamino Institutional Commodity Yield
    provider: "kamino",
    cluster: "mainnet-beta",
    providerReference: "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6",
    shareMint: "2bnxGUrAevL2i9zYtJWwPnAE2RmiPpRxjYnwv886DGCC",
    src: "/token-logos/earn/kamino-inst-commodity-yield.svg",
  },
  {
    // RockawayX RWA USDC
    provider: "kamino",
    cluster: "mainnet-beta",
    providerReference: "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP",
    shareMint: "DgHN3q3dSYAchNX7V3D4aYiTWMx8RHTgHbfPiwiqBkE9",
    src: KAMINO_KVAULT,
  },
  {
    // Sentora PYUSD
    provider: "kamino",
    cluster: "mainnet-beta",
    providerReference: "A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK",
    shareMint: "DCqyVY1SFCwq8unnexv9pjujVAC7jsmjfoUWBrNLvbY",
    src: KAMINO_KVAULT,
  },
  {
    // Steakhouse USDC, devnet mirror. Kamino's API indexes mainnet only, so it wears the mark
    // Kamino publishes for the production vault.
    provider: "kamino",
    cluster: "devnet",
    providerReference: "7319GuA3DwpJV1SHKKbyLp9MZwiopfc9rUKqZqWJua7J",
    shareMint: "F74v5TQDeAQB2rmS1dm6YTzPvaJ9pemd8aYVXaF9pcJs",
    src: KAMINO_KVAULT,
  },
  {
    // Jupiter Lend USDC (jlUSDC)
    provider: "jupiter_lend",
    cluster: "mainnet-beta",
    providerReference: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    shareMint: "9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D",
    src: "/token-logos/earn/jupiter-lend-usdc.webp",
  },
  {
    // Jupiter Lend USDT (jlUSDT)
    provider: "jupiter_lend",
    cluster: "mainnet-beta",
    providerReference: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    shareMint: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
    src: "/token-logos/earn/jupiter-lend-usdt.webp",
  },
];

const LOGO_BY_SHARE_MINT = new Map(EARN_STRATEGY_LOGOS.map((logo) => [logo.shareMint, logo]));

/**
 * The bundled mark for a shelf strategy's receipt token. A share mint names one vault on one
 * cluster, so the mint alone is enough where a surface holds no provider (a balance row);
 * pass `provider` where it does, and a mismatch resolves nothing.
 *
 * @param shareMint - The strategy's share mint.
 * @param provider - The provider the caller holds the strategy under, when it has one.
 * @returns The mark's path under `public/`, or undefined.
 */
export function earnStrategyLogo(
  shareMint: string | null | undefined,
  provider?: string
): string | undefined {
  const logo = shareMint ? LOGO_BY_SHARE_MINT.get(shareMint.trim()) : undefined;
  if (logo === undefined) return undefined;
  if (provider !== undefined && logo.provider !== provider) return undefined;
  return logo.src;
}
