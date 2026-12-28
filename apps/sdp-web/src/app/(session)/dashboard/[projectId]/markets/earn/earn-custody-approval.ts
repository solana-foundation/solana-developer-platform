import type { Operation } from "@sdp/types/operations";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { useCallback, useSyncExternalStore } from "react";
import { formatCustodyProviderName } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTimeWithZone } from "@/lib/date-format";

type Approval = Extract<Operation["nextAction"], { type: "sign_in_provider" }>;
export type ApprovalWindow = "checking" | "open" | "closed";

export interface ApprovalFormat {
  readonly t: ReturnType<typeof useTranslations>;
  readonly locale: string;
  readonly timeZone: string;
}

/** Reads the cutoff in the browser and wakes once it passes, even after polling ends. */
export function useCustodyApprovalWindow(expiresAt: string | undefined): ApprovalWindow {
  const deadline = expiresAt === undefined ? undefined : parseStoredTimestamp(expiresAt);
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: number | undefined;
      function schedule() {
        if (deadline === undefined) return;
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          // Browsers cap a timeout at a signed 32-bit delay.
          timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
        } else {
          notify();
        }
      }
      schedule();
      return () => window.clearTimeout(timer);
    },
    [deadline]
  );
  return useSyncExternalStore(
    subscribe,
    () => (deadline === undefined || deadline > Date.now() ? "open" : "closed"),
    () => (deadline === undefined ? "open" : "checking")
  );
}

function isHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    // The handoff renders as "Open {provider}", so credentials in the URL
    // string ("https://real-provider@attacker.example/") would navigate the
    // operator to a host the provider never named, under the provider's label.
    // The same credential-free https standard as isRenderableLogoUrl.
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

/** The approval instructions, deadline and safe handoff shown in both the review and toast. */
export function custodyApprovalView(
  approval: Approval,
  windowState: ApprovalWindow,
  { t, locale, timeZone }: ApprovalFormat
) {
  switch (windowState) {
    case "checking":
      return { stage: "checking", note: undefined, detail: undefined, action: undefined } as const;
    case "closed":
      return {
        stage: "closed",
        note: t("DashboardCustody.approvalWindowClosed"),
        detail: undefined,
        action: undefined,
      } as const;
    case "open": {
      const deadline = formatDateTimeWithZone(locale, timeZone, approval.expiresAt);
      return {
        stage: "open",
        note: approval.instructions,
        detail: deadline === null ? undefined : t("DashboardCustody.approveBy", { deadline }),
        action:
          approval.handoffUrl && isHttpsUrl(approval.handoffUrl)
            ? {
                label: t("DashboardEarn.core.openProvider", {
                  provider: formatCustodyProviderName(approval.provider),
                }),
                href: approval.handoffUrl,
              }
            : undefined,
      } as const;
    }
    default: {
      const exhaustive: never = windowState;
      return exhaustive;
    }
  }
}
