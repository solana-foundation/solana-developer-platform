import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/kit";

/**
 * Whether a mint address is outside SDP's well-known registry. Decided by the
 * address alone: a token's name and symbol are self-reported, so anyone can mint
 * a token called "USDC", and only the mint says which one it is.
 *
 * Values that are not mint addresses (native "SOL", a bare symbol, nothing) are
 * never called unknown, because there is no address to judge.
 *
 * @param mint - The token's mint address, as the API returned it.
 * @returns True when the value is a mint address the registry does not list.
 */
export function isUnknownMint(mint: string | null | undefined): mint is string {
  const trimmed = mint?.trim();
  if (!trimmed || !isAddress(trimmed)) return false;
  return !WELL_KNOWN_TOKEN_BY_MINT.has(trimmed);
}
