"use client";

import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { Badge } from "@sdp/ui/badge";
import { cn } from "@sdp/ui/cn";
import { useTranslations } from "@/i18n/provider";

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

/**
 * Marks a token amount whose mint is not on the well-known list, so a spoofed
 * "USDC" never reads like the real one. Renders nothing for a well-known mint.
 * The full address is in the badge's title so it can be checked.
 */
export function UnknownMintBadge({
  mint,
  className,
}: {
  mint: string | null | undefined;
  className?: string;
}) {
  const t = useTranslations();
  if (!isUnknownMint(mint)) return null;
  const address = mint.trim();
  return (
    <Badge
      variant="warning"
      className={cn("shrink-0 whitespace-nowrap px-1.5 py-0 text-[10px] leading-4", className)}
      title={t("Shared.SharedComponents.unknownMintHint", { mint: address })}
      data-unknown-mint={address}
    >
      {t("Shared.SharedComponents.unknownMint")}
    </Badge>
  );
}
