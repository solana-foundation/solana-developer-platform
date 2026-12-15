import { type SolanaCluster, WELL_KNOWN_TOKENS } from "./well-known-tokens";

/**
 * Jupiter Lend Earn program admitted by SDP's pinned SDK integration.
 *
 * Jupiter now publishes devnet program ids, but the pinned SDK's `main`
 * context derives mainnet PDAs, with no admitted devnet market identities.
 * Keep devnet closed until the SDK can build those markets
 * end-to-end instead of admitting one program id with mainnet accounts.
 */
export const JUPITER_LEND_EARN_PROGRAM_IDS = {
  devnet: undefined,
  // biome-ignore lint/security/noSecrets: public Solana program address
  "mainnet-beta": "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9",
} as const satisfies Record<SolanaCluster, string | undefined>;

/**
 * Jupiter programs Kora sees on deposits and redemptions. Earn calls Liquidity
 * by CPI and reads the rewards model as account data.
 */
export const JUPITER_LEND_SPONSORED_PROGRAMS = {
  devnet: [],
  "mainnet-beta": [
    JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"],
    // biome-ignore lint/security/noSecrets: public Jupiter Liquidity program address
    "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC",
  ],
} as const satisfies Record<SolanaCluster, readonly string[]>;

export const JUPITER_LEND_USDT = {
  symbol: WELL_KNOWN_TOKENS.USDT.symbol,
  cluster: "mainnet-beta",
  assetMint: WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address,
  // biome-ignore lint/security/noSecrets: public Solana mint address
  shareMint: "Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A",
  decimals: 6,
} as const;

/** Verified against https://lite-api.jup.ag/lend/v1/earn/tokens on 2026-12-07. */
export const JUPITER_LEND_USDC = {
  symbol: WELL_KNOWN_TOKENS.USDC.symbol,
  cluster: "mainnet-beta",
  assetMint: WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address,
  // biome-ignore lint/security/noSecrets: public Solana receipt mint address
  shareMint: "9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D",
  decimals: 6,
} as const;

export const JUPITER_LEND_MARKETS = [JUPITER_LEND_USDT, JUPITER_LEND_USDC] as const;
export type JupiterLendMarket = (typeof JUPITER_LEND_MARKETS)[number];
