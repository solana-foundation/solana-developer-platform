"use client";

import { CUSTODY_PROVIDER_CAPABILITIES } from "@sdp/types/custody";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import useSWR from "swr";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { fetchWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-workspace.data";
import { useTranslations } from "@/i18n/provider";

/** Batches and recurring payments both require signed bytes back from custody. */
export function supportsSynchronousSigning(wallet: PaymentsDashboardWallet): boolean {
  if (wallet.signingMode === "approval_required") return false;
  return (
    wallet.provider === undefined ||
    CUSTODY_PROVIDER_CAPABILITIES[wallet.provider].supportsSynchronousSigning
  );
}

/**
 * Loads payment action wallets with live balances while preserving the initial server wallet state.
 */
export function usePaymentsActionWallets(
  wallets: PaymentsDashboardWallet[],
  walletsError: string | null
): {
  liveWallets: PaymentsDashboardWallet[];
  walletsLoading: boolean;
  liveWalletsError: string | null;
} {
  const t = useTranslations();
  const { data: swrWallets, error: walletsFetchError } = useSWR<PaymentsDashboardWallet[]>(
    paymentsQueryKeys.actionWallets(),
    () => fetchWallets({ includeBalances: true }, t),
    {
      fallbackData: wallets.length > 0 ? wallets : undefined,
    }
  );
  const liveWallets = swrWallets ?? wallets;
  const walletsLoading = swrWallets === undefined && !walletsFetchError;
  const liveWalletsError = walletsFetchError
    ? walletsFetchError instanceof Error
      ? walletsFetchError.message
      : t("DashboardPayments.requestFailed")
    : swrWallets === undefined
      ? walletsError
      : null;

  return {
    liveWallets,
    walletsLoading,
    liveWalletsError,
  };
}
