"use client";

import { Badge } from "@sdp/ui/badge";
import { cn } from "@sdp/ui/cn";
import { useTranslations } from "@/i18n/provider";
import { useEarnReceiptTokens } from "@/lib/earn-receipt-tokens";
import { isUnknownMint } from "@/lib/unknown-mint";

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
  const receiptTokens = useEarnReceiptTokens();
  // SDP's own Earn receipt tokens are not on the well-known list, but they are not unknown.
  if (!isUnknownMint(mint) || receiptTokens.has(mint.trim())) return null;
  const address = mint.trim();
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
