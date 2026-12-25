"use client";

import type { EarnDepositEligibilityOnboarding } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { ArrowUpRightIcon } from "lucide-react";
import { useTranslations } from "@/i18n/provider";
import { isHttpsUrl } from "@/lib/https-url";

/** Opens the issuer's onboarding page and keeps the strategy open in SDP. */
export function EarnProviderOnboardingLink({
  onboarding,
}: {
  onboarding: EarnDepositEligibilityOnboarding;
}) {
  const t = useTranslations();
  // The URL crosses the wire untyped, so the render boundary verifies it like
  // the custody handoff's: a link is offered only for a credential-free https
  // destination, and a misconfigured one loses its link rather than serving
  // an unsafe one.
  if (!isHttpsUrl(onboarding.url)) return null;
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
