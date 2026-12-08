import type {
  PaymentSubscriptionPlan,
  PaymentSubscriptionPlanStatus,
  PaymentSubscriptionStatus,
  PaymentsDashboardWallet,
} from "@sdp/types/payments";
import type { StatusTone } from "@sdp/ui/status-text";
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

export const SUBSCRIPTIONS_HREF = "/dashboard/payments/subscriptions";

export function subscriptionHref(subscriptionId: string): string {
  return `${SUBSCRIPTIONS_HREF}/${encodeURIComponent(subscriptionId)}`;
}

export const PLAN_STATUS_KEYS = {
  draft: "DashboardPayments.subscriptions.planStatus.draft",
  activating: "DashboardPayments.subscriptions.planStatus.activating",
  activation_sent: "DashboardPayments.subscriptions.planStatus.activationSent",
  active: "DashboardPayments.subscriptions.planStatus.active",
  archived: "DashboardPayments.subscriptions.planStatus.archived",
} as const satisfies Record<PaymentSubscriptionPlanStatus, MessageKey>;

export const PLAN_STATUS_TONES = {
  draft: "attention",
  activating: "progress",
  activation_sent: "progress",
  active: "positive",
  archived: "neutral",
} as const satisfies Record<PaymentSubscriptionPlanStatus, StatusTone>;

export const SUBSCRIPTION_STATUS_KEYS = {
  pending_authorization: "DashboardPayments.subscriptions.status.pendingAuthorization",
  authorizing: "DashboardPayments.subscriptions.status.authorizing",
  active: "DashboardPayments.subscriptions.status.active",
  paused: "DashboardPayments.subscriptions.status.paused",
  canceling: "DashboardPayments.subscriptions.status.canceling",
  canceled: "DashboardPayments.subscriptions.status.canceled",
  expired: "DashboardPayments.subscriptions.status.expired",
} as const satisfies Record<PaymentSubscriptionStatus, MessageKey>;

export const SUBSCRIPTION_STATUS_TONES = {
  pending_authorization: "attention",
  authorizing: "progress",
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
