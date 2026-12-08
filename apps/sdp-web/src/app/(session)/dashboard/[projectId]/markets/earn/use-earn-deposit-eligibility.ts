"use client";

import type { EarnStrategy } from "@sdp/types/earn";
import useSWR from "swr";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnQueryKeys } from "./earn-query-key";

/** Only money-in needs issuer whitelisting. Never carry the previous wallet's approval. */
export function useEarnDepositEligibility(
  strategy: EarnStrategy | undefined,
  walletId: string | undefined
) {
  const workspace = useOptionalDashboardWorkspace();
  const required = strategy?.provider === "wisdomtree";
  const { data, error, isValidating, mutate } = useSWR(
    required && walletId
      ? earnQueryKeys.depositEligibility(workspace?.selectedProjectId, strategy.id, walletId)
      : null,
    () =>
      earnDashboardClient.depositEligibility({
        strategyId: strategy?.id ?? "",
        walletId: walletId ?? "",
      }),
    {
      keepPreviousData: false,
      revalidateOnMount: true,
      revalidateOnFocus: true,
      refreshInterval: 30_000,
      dedupingInterval: 1_000,
      shouldRetryOnError: false,
    }
  );
  let notice: "checking" | "unavailable" | "notApproved" | null = null;
  if (required && walletId) {
    notice = data?.eligible === true ? null : "notApproved";
    if (isValidating || !data) notice = "checking";
    if (error) notice = "unavailable";
  }
  return {
    allowed: !required || (!error && !isValidating && data?.eligible === true),
    notice,
    checking: isValidating,
    // SWR exposes the failure above; a button retry must not leak a rejected promise.
    refresh: () => mutate().catch(() => undefined),
  };
}
