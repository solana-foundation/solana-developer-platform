"use client";

import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { cn } from "@sdp/ui/cn";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatListTokenAmount } from "@/lib/token-amount-format";

export function AmountBalanceReadout({
  available,
  assetLabel,
  exceeds,
  onMax,
}: {
  /** Null when the wallet's balance could not be read. */
  available: string | null;
  assetLabel: string;
  exceeds: boolean;
  onMax?: () => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  if (available === null) {
    return (
      <span className="whitespace-nowrap text-sm text-tertiary">
        {t("DashboardPayments.ramps.balanceUnread")}
      </span>
    );
  }
  const trimmedAssetLabel = assetLabel.trim();
  const displayAssetLabel =
    WELL_KNOWN_TOKEN_BY_MINT.get(trimmedAssetLabel)?.symbol ?? shortenAddress(trimmedAssetLabel);
  const displayAvailable = formatListTokenAmount(available, locale);
  const fullReadout = `${available} ${assetLabel}`;
  const displayReadout = `${displayAvailable} ${displayAssetLabel}`;

  return (
    <div className="flex items-center gap-2.5 text-sm">
      <span
        className={cn("whitespace-nowrap", exceeds ? "text-error" : "text-tertiary")}
        title={displayReadout === fullReadout ? undefined : fullReadout}
      >
        {displayReadout}
      </span>
      {onMax ? (
        <>
          <span className="h-3.5 w-px shrink-0 bg-border-strong" aria-hidden="true" />
          <button
            type="button"
            className="shrink-0 rounded-md bg-fill-strong px-2 py-0.5 text-xs font-semibold text-secondary transition-colors hover:bg-border-strong"
            onClick={onMax}
          >
            {t("DashboardPayments.ramps.max")}
          </button>
        </>
      ) : null}
    </div>
  );
}
