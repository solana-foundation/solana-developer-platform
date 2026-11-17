"use client";

import type {
  PaymentSubscriptionPlan,
  PaymentSubscriptionPlanStatus,
  PaymentSubscriptionStatus,
  PaymentsDashboardWallet,
} from "@sdp/types/payments";
import { Button } from "@sdp/ui/button";
import type { StatusTone } from "@sdp/ui/status-text";
import { useEffect, useRef } from "react";
import {
  formatDisplayAmount,
  resolveTokenByMint,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import {
  formatPeriodHours,
  resolveTokenLabel,
  type Translate,
} from "@/app/(session)/dashboard/[projectId]/payments/recurring/recurring-payments-shared";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";

export const SUBSCRIPTIONS_HREF = "/dashboard/payments/subscriptions";

export function subscriptionHref(subscriptionId: string): string {
  return `${SUBSCRIPTIONS_HREF}/${encodeURIComponent(subscriptionId)}`;
}

export const PLAN_STATUS_KEYS = {
  draft: "DashboardPayments.subscriptions.planStatus.draft",
  active: "DashboardPayments.subscriptions.planStatus.active",
  archived: "DashboardPayments.subscriptions.planStatus.archived",
} as const satisfies Record<PaymentSubscriptionPlanStatus, MessageKey>;

export const PLAN_STATUS_TONES = {
  draft: "attention",
  active: "positive",
  archived: "neutral",
} as const satisfies Record<PaymentSubscriptionPlanStatus, StatusTone>;

export const SUBSCRIPTION_STATUS_KEYS = {
  pending_authorization: "DashboardPayments.subscriptions.status.pendingAuthorization",
  active: "DashboardPayments.subscriptions.status.active",
  paused: "DashboardPayments.subscriptions.status.paused",
  canceling: "DashboardPayments.subscriptions.status.canceling",
  canceled: "DashboardPayments.subscriptions.status.canceled",
  expired: "DashboardPayments.subscriptions.status.expired",
} as const satisfies Record<PaymentSubscriptionStatus, MessageKey>;

export const SUBSCRIPTION_STATUS_TONES = {
  pending_authorization: "attention",
  active: "positive",
  paused: "attention",
  canceling: "progress",
  canceled: "neutral",
  expired: "neutral",
} as const satisfies Record<PaymentSubscriptionStatus, StatusTone>;

/** A mint's label: an issued token's symbol, a well-known token's, or a held balance's. */
export function subscriptionTokenLabel(
  mint: string,
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>,
  wallets: PaymentsDashboardWallet[]
): string {
  return resolveTokenByMint(mint, issuedTokensByMint, resolveTokenLabel(mint, wallets)).tokenName;
}

/** "25 USDC · Every 30 days": what a plan charges, and how often. */
export function subscriptionPlanTerms(
  plan: Pick<PaymentSubscriptionPlan, "amount" | "periodHours">,
  tokenLabel: string,
  locale: string,
  t: Translate
): string {
  return t("DashboardPayments.subscriptions.planTerms", {
    amount: formatDisplayAmount(plan.amount, tokenLabel, locale),
    period: formatPeriodHours(plan.periodHours, t),
  });
}

/**
 * The inline question a lasting action asks before it acts: what it means, then Keep and the
 * action. It takes focus as it opens.
 */
export function ConfirmPanel({
  head,
  body,
  confirmLabel,
  busy,
  onKeep,
  onConfirm,
}: {
  head: string;
  body: string;
  confirmLabel: string;
  busy: boolean;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations();
  const panelRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
    panelRef.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <fieldset
      ref={panelRef}
      aria-label={head}
      className="min-w-0 rounded-card border border-error/32 bg-error/8 p-4 text-body"
    >
      <p className="max-w-[40em] text-secondary">
        <b className="mb-1 block font-medium text-error">{head}</b>
        {body}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-4">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onKeep}>
          {t("DashboardPayments.subscriptions.keep")}
        </Button>
        <Button type="button" variant="destructive" size="sm" loading={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </fieldset>
  );
}
