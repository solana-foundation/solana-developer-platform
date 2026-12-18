"use client";

import { Badge } from "@sdp/ui/badge";
import { cn } from "@sdp/ui/cn";
import { useTranslations } from "@/i18n/provider";
import { useEarnReceiptTokens } from "@/lib/earn-receipt-tokens";
import { isUnknownMint } from "@/lib/unknown-mint";
import { useSolanaCluster } from "@/lib/use-solana-cluster";

/**
 * Marks a token amount whose mint is not on the well-known list for the project's cluster, so a
 * spoofed "USDC" never reads like the real one. Renders nothing for a well-known mint, one of
 * SDP's Earn receipt tokens, or a token the project issued. The full address is in the badge's
 * title so it can be checked.
 *
 * @param props.mint - The amount's mint address.
 * @param props.issued - Whether the mint is a token this project issued; each surface reads it
 * from its own issued-token data.
 * @param props.receiptToken - Whether the surface already knows the mint as an Earn receipt
 * token SDP tracks (a wallet's own Earn holding), beyond discovery's shelf.
 */
export function UnknownMintBadge({
  mint,
  issued,
  receiptToken = false,
  className,
}: {
  mint: string | null | undefined;
  issued: boolean;
  receiptToken?: boolean;
  className?: string;
}) {
  const cluster = useSolanaCluster();
  const address = mint?.trim();
  if (issued || receiptToken || !address || !isUnknownMint(address, cluster)) {
    return null;
  }
  return <UnlistedMintBadge address={address} className={className} />;
}

/**
 * The badge for a mint off the well-known list. A separate component so Earn discovery is read
 * only for a mint that needs the receipt-token check, never for rows of known or issued tokens.
 */
function UnlistedMintBadge({ address, className }: { address: string; className?: string }) {
  const t = useTranslations();
  const receiptTokens = useEarnReceiptTokens();
  if (receiptTokens.has(address)) {
    return null;
  }
  return (
    <Badge
      variant="warning"
      className={cn("shrink-0 whitespace-nowrap px-1.5 py-0 text-xs", className)}
      title={t("Shared.SharedComponents.unknownMintHint", { mint: address })}
      data-unknown-mint={address}
    >
      {t("Shared.SharedComponents.unknownMint")}
    </Badge>
  );
}
