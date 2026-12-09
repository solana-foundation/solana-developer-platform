"use client";

import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import useSWR from "swr";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnQueryKeys } from "./earn-query-key";

export const EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS = 30_000;

export type EarnDepositEligibilityStatus =
  | "not_required"
  | "select_wallet"
  | "checking"
  | "approved"
  | "not_approved"
  | "unavailable";

/** A background read retains approval for this key; a changed wallet never inherits it. */
export function useEarnDepositEligibility(
  strategy: Pick<EarnStrategyWithCapabilities, "id" | "capabilities"> | undefined,
  walletId: string | undefined
) {
  const workspace = useOptionalDashboardWorkspace();
  const required =
    strategy !== undefined && strategy.capabilities.depositEligibilityOnboarding !== null;
  const { data, error, mutate } = useSWR(
    required && walletId
      ? earnQueryKeys.depositEligibility(workspace?.selectedProjectId, strategy.id, walletId)
      : null,
    ([, , strategyId, walletId]) =>
      earnDashboardClient.depositEligibility({ strategyId, walletId }),
    {
      // Dashboard readers normally retain the previous key's data.
      keepPreviousData: false,
      refreshInterval: EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS,
      shouldRetryOnError: false,
    }
  );
  let status: EarnDepositEligibilityStatus = "not_required";
  if (required) {
    status = "select_wallet";
    if (walletId) {
      status = "checking";
      if (data) status = data.eligible ? "approved" : "not_approved";
      if (error) status = "unavailable";
    }
  }
  return {
    status,
    // SWR owns the error state; a button retry must not leak its rejected promise.
    refresh: () => mutate().catch(() => undefined),
  };
}
