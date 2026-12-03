import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";

/** Base58 Solana addresses are 32 to 44 characters; anything shorter is a symbol, not a mint. */
const MINT_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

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
  if (!trimmed || !MINT_ADDRESS_PATTERN.test(trimmed)) return false;
  return !WELL_KNOWN_TOKEN_BY_MINT.has(trimmed);
}
