"use client";

import { TableCell } from "@sdp/ui/table";
import { TableRow } from "@solana/design-system/table";
import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslations } from "@/i18n/provider";
import { EarnRowIdentity } from "./earn-page-blocks";
import { StrategyDetailsModal } from "./strategy-details-modal";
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

/** All catalogue rows open the same modal without intercepting their action buttons. */
export function StrategyDetailsRow({
  asset,
  name,
  detail,
  identityClassName,
  children,
  details,
  action,
  disabled,
}: {
  asset?: { mint: string; symbol: string };
  name: string;
  detail: string;
  identityClassName: string;
  children: ReactNode;
  details: ReactNode;
  action?: (close: () => void) => ReactNode;
  /** A definition still loading hides the disclosure instead of opening empty. */
  disabled?: boolean;
}) {
  const { detailsId, isOpen, open, close } = useStrategyDisclosure();
  const t = useTranslations();
  return (
    <>
      <TableRow
        aria-label={t("DashboardMarkets.strategyDetails.show", { name })}
        data-earn-details-id={detailsId}
        className={
          disabled
            ? "cursor-default"
            : "cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-strong"
        }
        onClick={
          disabled
            ? undefined
            : (event) => {
                if (!isStrategyRowControl(event.target)) open();
              }
        }
      >
        <TableCell className={identityClassName}>
          <EarnRowIdentity
            asset={asset}
            name={name}
            detail={
              <span className="inline-flex max-w-full items-center">
                <span className="truncate">{detail}</span>
                {disabled ? null : (
                  <StrategyDetailsTrigger detailsId={detailsId} name={name} onOpen={open} />
                )}
              </span>
            }
          />
        </TableCell>
        {children}
      </TableRow>
      {isOpen ? (
        <StrategyDetailsModal
          detailsId={detailsId}
          name={name}
          onClose={close}
          action={action?.(close)}
        >
          {details}
        </StrategyDetailsModal>
      ) : null}
    </>
  );
}
