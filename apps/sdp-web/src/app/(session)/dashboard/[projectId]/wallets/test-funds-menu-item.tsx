"use client";

import { DropdownMenuItem } from "@sdp/ui/dropdown-menu";
import { Droplets } from "lucide-react";
import { useTranslations } from "@/i18n/provider";

/**
 * The wallet card menu's way into the Get test funds dialog, named like the wallet page's button.
 * Funding is `wallets.execute`, so a member sees it disabled and marked admin only.
 */
export function TestFundsMenuItem({
  canRequest,
  onSelect,
}: {
  canRequest: boolean;
  onSelect: () => void;
}) {
  const t = useTranslations();
  return (
    <DropdownMenuItem onSelect={onSelect} disabled={!canRequest}>
      <Droplets className="h-4 w-4" />
      {canRequest
        ? t("DashboardCustody.testFunds.open")
        : t("DashboardCustody.testFunds.openAdminOnly")}
    </DropdownMenuItem>
  );
}
