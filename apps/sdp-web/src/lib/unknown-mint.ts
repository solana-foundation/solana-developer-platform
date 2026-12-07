import { type SolanaCluster, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/kit";

/**
 * Whether a mint address is outside SDP's well-known registry on the project's cluster. Decided
 * by the address alone: a token's name and symbol are self-reported, so anyone can mint a token
 * called "USDC", and only the mint says which one it is. A registry mint listed only on another
 * cluster is unknown here, since that address names nothing SDP vouches for on this one.
 *
 * Values that are not mint addresses (native "SOL", a bare symbol, nothing) are never called
 * unknown, because there is no address to judge.
 *
 * @param mint - The token's mint address, trimmed, as the API returned it.
 * @param cluster - The project's cluster.
 * @returns True when the value is a mint address the registry does not list on `cluster`.
 */
export function isUnknownMint(mint: string | null | undefined, cluster: SolanaCluster): boolean {
  if (!mint || !isAddress(mint)) return false;
  return !WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.clusters.includes(cluster);
}
