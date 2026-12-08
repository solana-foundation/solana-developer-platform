"use client";

import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sdp/ui/dropdown-menu";
import { ArrowUpRight, ChevronDown, Ellipsis, EllipsisVertical, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { type ComponentProps, useId, useState } from "react";
import { GetTestFundsDialog } from "@/app/(session)/dashboard/[projectId]/wallets/get-test-funds-dialog";
import { TestFundsMenuItem } from "@/app/(session)/dashboard/[projectId]/wallets/test-funds-menu-item";
import { useWalletActions } from "@/app/(session)/dashboard/[projectId]/wallets/use-wallet-actions";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";

interface WalletActionsMenuProps {
  walletAddress: string;
  walletId: string;
  walletLabel: string | null;
  supportsSignerCheck?: boolean;
  /** A restricted wallet cannot sign; like the wallet page, its menu offers no test funds. */
  isRuntimeExecutionAllowed: boolean;
  triggerLabel?: string;
  /** `kebab` is the wallet card's quiet vertical-dots trigger. */
  triggerMode?: "button" | "icon" | "kebab";
  triggerClassName?: string;
  /** Leads the menu with a link to the wallet, for surfaces that are not the wallet's own page. */
  openHref?: string;
}

function formatWalletLabel(walletLabel: string | null, walletAddress: string): string {
  const trimmed = walletLabel?.trim();
  if (trimmed) return trimmed;
  return `${walletAddress.slice(0, 6)}...${walletAddress.slice(-6)}`;
}

/** The prove-ownership item's label: running, unsupported by the provider, or admin only. */
function proveOwnershipLabelKey({
  isBusy,
  supportsSignerCheck,
  canUseSignerCheck,
}: {
  isBusy: boolean;
  supportsSignerCheck: boolean;
  canUseSignerCheck: boolean;
}) {
  if (isBusy) return "DashboardCustody.proving";
  if (!supportsSignerCheck) return "DashboardCustody.proveOwnershipUnsupported";
  if (canUseSignerCheck) return "DashboardCustody.proveOwnership";
  return "DashboardCustody.proveOwnershipAdminOnly";
}

/**
 * The menu's trigger. Radix's `asChild` hands it the trigger's props and ref, which it passes on
 * to the button.
 */
function WalletActionsTrigger({
  mode,
  label,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "children" | "type"> & {
  mode: "button" | "icon" | "kebab";
  label: string;
}) {
  if (mode === "button") {
    return (
      <Button
        {...props}
        type="button"
        variant="secondary"
        size="sm"
        className={cn("whitespace-nowrap", className)}
        iconRight={<ChevronDown className="size-4" />}
      >
        {label}
      </Button>
    );
  }
  return (
    <Button
      {...props}
      type="button"
      variant={mode === "kebab" ? "ghost" : "outline"}
      size="icon-sm"
      className={className}
    >
      {mode === "kebab" ? (
        <EllipsisVertical className="size-4.5" />
      ) : (
        <Ellipsis className="h-4 w-4" />
      )}
    </Button>
  );
}

export function WalletActionsMenu({
  walletAddress,
  walletId,
  walletLabel,
  supportsSignerCheck = true,
  isRuntimeExecutionAllowed,
  triggerLabel,
  triggerMode = "icon",
  triggerClassName,
  openHref,
}: WalletActionsMenuProps) {
  const t = useTranslations();
  const { dashboardAccess } = useDashboardWorkspace();
  const { isBusy, canRunSignerCheck, runSignerCheck, offersTestFunds, canRequestTestFunds } =
    useWalletActions({
      walletId,
      supportsSignerCheck,
    });
  const [isTestFundsOpen, setTestFundsOpen] = useState(false);
  // The overview renders each wallet's menu twice (cards, and the desktop list), so the dialog
  // hands focus back to this menu's trigger, not the first one carrying the wallet's id.
  const triggerId = useId();
  const offersTestFundsHere = offersTestFunds && isRuntimeExecutionAllowed;
  const resolvedWalletLabel = formatWalletLabel(walletLabel, walletAddress);
  const resolvedTriggerLabel = triggerLabel ?? t("DashboardCustody.actions");

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <WalletActionsTrigger
            mode={triggerMode}
            label={resolvedTriggerLabel}
            aria-label={t("DashboardCustody.walletActionsFor", { wallet: resolvedWalletLabel })}
            className={triggerClassName}
            disabled={isBusy}
            data-test-funds-trigger={triggerId}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-52"
          // Opening the dialog closes the menu; focus stays with the dialog, not the trigger.
          onCloseAutoFocus={(event) => {
            if (isTestFundsOpen) event.preventDefault();
          }}
        >
          {openHref ? (
            <>
              <DropdownMenuItem asChild>
                <Link href={openHref}>
                  <ArrowUpRight className="h-4 w-4" />
                  {t("DashboardCustody.openWallet")}
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem onSelect={runSignerCheck} disabled={isBusy || !canRunSignerCheck}>
            <ShieldCheck className="h-4 w-4" />
            {t(
              proveOwnershipLabelKey({
                isBusy,
                supportsSignerCheck,
                canUseSignerCheck: dashboardAccess.capabilities.canUseWalletSignerCheck,
              })
            )}
          </DropdownMenuItem>
          {offersTestFundsHere ? (
            <>
              <DropdownMenuSeparator />
              <TestFundsMenuItem
                canRequest={canRequestTestFunds}
                onSelect={() => setTestFundsOpen(true)}
              />
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {offersTestFundsHere && canRequestTestFunds ? (
        <GetTestFundsDialog
          isOpen={isTestFundsOpen}
          onClose={() => setTestFundsOpen(false)}
          walletId={walletId}
          walletAddress={walletAddress}
          triggerId={triggerId}
        />
      ) : null}
    </>
  );
}
