"use client";

import type { ComponentType } from "react";
import DashboardLoading from "@/app/(session)/dashboard/[projectId]/(home)/loading";
import AllowlistLoading from "@/app/(session)/dashboard/[projectId]/allowlist/loading";
import ApiKeyEditLoading from "@/app/(session)/dashboard/[projectId]/api-keys/[keyId]/edit/loading";
import { ApiKeysListSkeleton } from "@/app/(session)/dashboard/[projectId]/api-keys/api-key-page-skeletons";
import ApiKeyNewLoading from "@/app/(session)/dashboard/[projectId]/api-keys/new/loading";
import { HeliusRingsSkeleton } from "@/app/(session)/dashboard/[projectId]/helius-rings/helius-rings-skeleton";
import {
  IntegrationDetailSkeleton,
  IntegrationsFlagsSkeleton,
} from "@/app/(session)/dashboard/[projectId]/integrations/integrations-skeleton";
import { PrivateChannelsSetupSkeleton } from "@/app/(session)/dashboard/[projectId]/integrations/private-channels/private-channels-route-skeletons";
import {
  CurrentIssuanceCreateSkeleton,
  CurrentIssuanceDetailSkeleton,
  CurrentIssuancePageSkeleton,
} from "@/app/(session)/dashboard/[projectId]/issuance/issuance-route-skeletons";
import { EarnPageSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-page-skeleton";
import { EarnStrategyRecordSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-record/strategy-record-skeleton";
import {
  DvpCreateSkeleton,
  DvpTradeDetailSkeleton,
  DvpTradesSkeleton,
  MarketsOverviewFlagsSkeleton,
} from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import {
  AccountPageSkeleton,
  FeedbackPageSkeleton,
  SettingsPageSkeleton,
} from "@/app/(session)/dashboard/[projectId]/operations-card-page-skeletons";
import CounterpartyDirectoryLoading from "@/app/(session)/dashboard/[projectId]/payments/counterparty/loading";
import { PaymentsPageSkeleton } from "@/app/(session)/dashboard/[projectId]/payments/payments-page-skeleton";
import {
  CounterpartyCreateSkeleton,
  CounterpartyDetailSkeleton,
  PaymentRequestCreateSkeleton,
  PaymentRequestDetailSkeleton,
  PaymentsDepositPageSkeleton,
  PaymentsPayPageSkeleton,
  PaymentsTransactionsPageSkeleton,
  PaymentTransactionDetailSkeleton,
  RecurringPaymentCreateSkeleton,
  RecurringPaymentDetailSkeleton,
  RecurringPaymentsPageSkeleton,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-route-skeletons";
import PaymentRequestsLoading from "@/app/(session)/dashboard/[projectId]/payments/requests/loading";
import TokenHoldingsLoading from "@/app/(session)/dashboard/[projectId]/tokens/loading";
import {
  WalletDetailSkeleton,
  WalletSetupSkeleton,
  WalletsOverviewSkeleton,
} from "@/app/(session)/dashboard/[projectId]/wallets/wallet-route-skeletons";
import type { DashboardFlags } from "@/flags/dashboard";
import type { DashboardLoadingRoute } from "@/lib/dashboard-navigation-loading";

interface PageLoadingProps {
  /** The shell's flag snapshot, for skeletons that draw only what the page will render. */
  flags?: DashboardFlags;
  /**
   * The `?tab=` of the page a loading screen paints in place of this URL (null for none), as on
   * `/workspace-loading`. Omitted, a tabbed skeleton reads this URL's.
   */
  tab?: string | null;
}

export function resolvePageLoadingComponent(
  route: DashboardLoadingRoute
): ComponentType<PageLoadingProps> {
  return resolveCurrentPageLoadingComponent(route);
}

function resolveCurrentPageLoadingComponent(
  route: DashboardLoadingRoute
): ComponentType<PageLoadingProps> {
  switch (route) {
    case "home":
      return DashboardLoading;
    case "integrations":
      return IntegrationsFlagsSkeleton;
    case "integration-detail":
      return IntegrationDetailSkeleton;
    case "private-channels-setup":
      return PrivateChannelsSetupSkeleton;
    case "token-holdings":
      return TokenHoldingsLoading;
    case "wallets-overview":
      return WalletsOverviewSkeleton;
    case "wallet-setup":
      return WalletSetupSkeleton;
    case "wallet-detail":
      return WalletDetailSkeleton;
    case "issuance-overview":
      return CurrentIssuancePageSkeleton;
    case "issuance-create":
      return CurrentIssuanceCreateSkeleton;
    case "issuance-detail":
      return CurrentIssuanceDetailSkeleton;
    case "payments-overview":
      return PaymentsPageSkeleton;
    case "markets-overview":
      return MarketsOverviewFlagsSkeleton;
    case "earn":
      return EarnPageSkeleton;
    case "earn-strategy":
      return EarnStrategyRecordSkeleton;
    case "dvp-trades":
      return DvpTradesSkeleton;
    case "dvp-trade-create":
      return DvpCreateSkeleton;
    case "dvp-trade-detail":
      return DvpTradeDetailSkeleton;
    case "payments-transactions":
      return PaymentsTransactionsPageSkeleton;
    case "payment-transaction-detail":
      return PaymentTransactionDetailSkeleton;
    case "payments-pay":
      return PaymentsPayPageSkeleton;
    case "payments-deposit":
      return PaymentsDepositPageSkeleton;
    case "payment-requests":
      return PaymentRequestsLoading;
    case "payment-request-create":
      return PaymentRequestCreateSkeleton;
    case "payment-request-detail":
      return PaymentRequestDetailSkeleton;
    case "counterparty-directory":
      return CounterpartyDirectoryLoading;
    case "counterparty-create":
      return CounterpartyCreateSkeleton;
    case "counterparty-detail":
      return CounterpartyDetailSkeleton;
    case "recurring-payments":
      return RecurringPaymentsPageSkeleton;
    case "recurring-payment-create":
      return RecurringPaymentCreateSkeleton;
    case "recurring-payment-detail":
      return RecurringPaymentDetailSkeleton;
    // Subscriptions lay out as the recurring list and record do.
    case "subscriptions":
      return RecurringPaymentsPageSkeleton;
    case "subscription-detail":
      return RecurringPaymentDetailSkeleton;
    case "api-keys-list":
      return ApiKeysListSkeleton;
    case "api-key-new":
      return ApiKeyNewLoading;
    case "api-key-edit":
      return ApiKeyEditLoading;
    case "settings":
      return SettingsPageSkeleton;
    case "account":
      return AccountPageSkeleton;
    case "feedback":
      return FeedbackPageSkeleton;
    case "helius-rings":
      return HeliusRingsSkeleton;
    case "allowlist":
      return AllowlistLoading;
  }
}
