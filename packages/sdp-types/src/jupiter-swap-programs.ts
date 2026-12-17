/** Jupiter v6 builds every mainnet Earn funding swap and provider DEX exit. */
// biome-ignore lint/security/noSecrets: Public Jupiter aggregator program.
export const JUPITER_AGGREGATOR_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

// The mainnet swap group in Kora. Keep Jupiter's case-sensitive routing
// labels paired with the programs checked in the simulated transaction.
export const JUPITER_SWAP_SPONSORED_VENUES = {
  // biome-ignore lint/security/noSecrets: Public Raydium CLMM program.
  "Raydium CLMM": "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  // biome-ignore lint/security/noSecrets: Public Perena program.
  Perena: "NUMERUNsFCP3kuNmWZuXtm1AaQCPj9uw6Guv2Ekoi5P",
  // biome-ignore lint/security/noSecrets: Public Whirlpool program.
  Whirlpool: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
} as const satisfies Record<string, string>;

/** Jupiter `/build` filter for sponsored deposits, including compact retries. */
export const JUPITER_SWAP_SPONSORED_DEXES = Object.keys(JUPITER_SWAP_SPONSORED_VENUES).join(",");

/** Swap programs admitted in addition to the strategy's own programs. */
export const JUPITER_SWAP_SPONSORED_PROGRAMS: readonly string[] = [
  JUPITER_AGGREGATOR_PROGRAM_ID,
  ...Object.values(JUPITER_SWAP_SPONSORED_VENUES),
];
