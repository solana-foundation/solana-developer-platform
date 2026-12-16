"use client";

import type { CustodyProvider, ProviderPolicyCheck } from "@sdp/types/custody";
import { isByokCustodyProvider } from "@sdp/types/custody";
import { Callout } from "@sdp/ui/callout";
import { toast } from "sonner";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import { formatCustodyProviderName } from "./provider-catalog";

export function useWalletCreationToast() {
  const t = useTranslations();
  return function notifyCreated(title: string, policy?: ProviderPolicyCheck) {
    if (!policy || policy.status === "present") {
      toast.success(title);
      return;
    }
    toast.warning(title, {
      description:
        policy.status === "missing"
          ? t("DashboardCustody.walletCreatedMissingPolicy")
          : t("DashboardCustody.walletCreatedUnknownPolicy"),
    });
  };
}

const POLICY_TITLE = {
  present: "providerPolicyPresent",
  missing: "providerPolicyMissing",
  unknown: "providerPolicyUnknown",
} as const satisfies Record<ProviderPolicyCheck["status"], string>;

/** Every translated body the advisory can show. */
type PolicyBody =
  | "providerPolicyPresentBody"
  | "providerPolicyMissingBody"
  | "providerPolicyMissingWalletBody"
  | "providerPolicyDeniedBody"
  | "providerPolicyUnavailableBody"
  | "providerPolicyUnreadableBody"
  | "providerPolicyNotCheckedBody"
  | "providerPolicyStaleBody"
  | "providerPolicyCredentialChangedBody";

/**
 * The one thing this observation says, decided by its reason: each reason names
 * what SDP saw and what the reader can do, and mentions the next check only where
 * that check can change the result on its own.
 */
function policyBody(check: ProviderPolicyCheck, scope: "connection" | "wallet"): PolicyBody {
  switch (check.reason) {
    case "policy_detected":
      return "providerPolicyPresentBody";
    case "no_policy":
      return scope === "wallet" ? "providerPolicyMissingWalletBody" : "providerPolicyMissingBody";
    case "access_denied":
      return "providerPolicyDeniedBody";
    case "provider_unavailable":
      return "providerPolicyUnavailableBody";
    case "unsupported_response":
      return "providerPolicyUnreadableBody";
    case "not_checked":
      return "providerPolicyNotCheckedBody";
    case "stale":
      return "providerPolicyStaleBody";
    case "credential_changed":
      return "providerPolicyCredentialChangedBody";
    default: {
      const exhaustive: never = check.reason;
      throw new Error(`Unhandled provider policy reason: ${exhaustive}`);
    }
  }
}

/** The same advisory is visible on the connection and on each wallet, including for viewers. */
export function ProviderPolicyCallout({
  check,
  provider,
  scope,
  className,
}: {
  check: ProviderPolicyCheck | undefined;
  provider: CustodyProvider | null;
  /** The surface showing the advisory: one wallet, or the wallets of a connection. */
  scope: "connection" | "wallet";
  className?: string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  if (!check || !provider || !isByokCustodyProvider(provider)) return null;
  const name = formatCustodyProviderName(provider);
  const checkedAt = check.checkedAt ? formatDateTime(locale, timeZone, check.checkedAt) : null;
  return (
    <Callout
      className={className}
      variant={check.status === "present" ? "neutral" : "warning"}
      title={t(`DashboardCustody.${POLICY_TITLE[check.status]}`)}
    >
      <p>
        {provider === "privy"
          ? t(
              scope === "wallet"
                ? "DashboardCustody.privyPolicyDirect"
                : "DashboardCustody.privyPolicyConnection"
            )
          : t(`DashboardCustody.${policyBody(check, scope)}`, { provider: name })}
      </p>
      {checkedAt ? (
        <p className="mt-2 text-caption text-secondary">
          {t("DashboardCustody.providerPolicyCheckedAt", { at: checkedAt })}
        </p>
      ) : null}
    </Callout>
  );
}
