"use client";

import type { EarnDepositEligibilityOnboarding } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { ArrowUpRightIcon } from "lucide-react";
import { useTranslations } from "@/i18n/provider";

/** Opens the issuer's onboarding page and keeps the strategy open in SDP. */
export function EarnProviderOnboardingLink({
  onboarding,
}: {
  onboarding: EarnDepositEligibilityOnboarding;
}) {
  const t = useTranslations();
  return (
    <Button
      asChild
      iconRight={<ArrowUpRightIcon aria-hidden="true" className="size-4" />}
      size="sm"
      variant="outline"
    >
      <a href={onboarding.url} rel="noopener noreferrer" target="_blank">
        {t("DashboardEarn.core.eligibilityOnboarding", { issuer: onboarding.label })}
      </a>
    </Button>
  );
}
