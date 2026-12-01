"use client";

import { TableCell } from "@sdp/ui/table";
import { TableRow } from "@solana/design-system/table";
import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslations } from "@/i18n/provider";
import { EarnRowIdentity } from "./earn-page-blocks";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { StrategyDetailsModal } from "./strategy-details-modal";
import { hasStrategyDetails, type StrategyForDetails } from "./strategy-details-sections";
import { isStrategyRowControl, useStrategyDisclosure } from "./use-strategy-disclosure";

export function StrategyDetailsTrigger({
  detailsId,
  name,
  onOpen,
  disabled,
}: {
  detailsId: string;
  name: string;
  onOpen: () => void;
  disabled?: boolean;
}) {
  const t = useTranslations();
  // Click or keyboard only: no `title`, so hovering the icon opens nothing.
  return (
    <button
      type="button"
      aria-label={t("DashboardMarkets.strategyDetails.show", { name })}
      aria-haspopup="dialog"
      data-earn-details-id={detailsId}
      onClick={onOpen}
      disabled={disabled}
      className="ms-1.5 inline-flex shrink-0 items-center rounded-sm align-middle text-tertiary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong disabled:pointer-events-none disabled:opacity-50"
    >
      <InfoIcon aria-hidden="true" className="size-3.5" />
    </button>
  );
}

/**
 * All catalogue rows open the same modal without intercepting their action buttons. A row
 * whose strategy reports nothing beyond the row itself, or whose definition is still loading,
 * stays a plain row: no info icon, no click, no "show details" name.
 */
export function StrategyDetailsRow({
  asset,
  name,
  detail,
  identityClassName,
  children,
  strategy,
  action,
}: {
  asset?: { mint: string; symbol: string };
  name: string;
  detail: string;
  identityClassName: string;
  children: ReactNode;
  /** Undefined while the strategy's definition loads. */
  strategy: StrategyForDetails | undefined;
  action?: (close: () => void) => ReactNode;
}) {
  const { detailsId, isOpen, open, close } = useStrategyDisclosure();
  const t = useTranslations();
  const detailed = strategy !== undefined && hasStrategyDetails(strategy) ? strategy : undefined;
  return (
    <>
      <TableRow
        aria-label={detailed ? t("DashboardMarkets.strategyDetails.show", { name }) : undefined}
        data-earn-details-id={detailsId}
        className={
          detailed
            ? "cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-strong"
            : "cursor-default"
        }
        onClick={
          detailed
            ? (event) => {
                if (!isStrategyRowControl(event.target)) open();
              }
            : undefined
        }
      >
        <TableCell className={identityClassName}>
          <EarnRowIdentity
            asset={asset}
            name={name}
            detail={
              <span className="inline-flex max-w-full items-center">
                <span className="truncate">{detail}</span>
                {detailed ? (
                  <StrategyDetailsTrigger detailsId={detailsId} name={name} onOpen={open} />
                ) : null}
              </span>
            }
          />
        </TableCell>
        {children}
      </TableRow>
      {isOpen && detailed ? (
        <StrategyDetailsModal
          detailsId={detailsId}
          name={name}
          onClose={close}
          action={action?.(close)}
        >
          <EarnStrategyDetails strategy={detailed} />
        </StrategyDetailsModal>
      ) : null}
    </>
  );
}
