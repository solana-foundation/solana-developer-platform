"use client";

import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import useSWR from "swr";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnQueryKeys } from "./earn-query-key";

/** A strategy row as discovery serves it: with the adapter capabilities. */
type GatedStrategy = EarnStrategy & Pick<EarnCoreStrategy, "capabilities">;

/** Only money-in needs issuer whitelisting. Never carry the previous wallet's approval. */
export function useEarnDepositEligibility(
  strategy: GatedStrategy | undefined,
  walletId: string | undefined
) {
  const workspace = useOptionalDashboardWorkspace();
  // The API's own capability dispatch (`supportsDepositEligibility`), carried
  // on the strategy row: a second gated provider turns this on without the
  // dashboard ever naming it.
  const required = strategy?.capabilities.depositEligibilityGate === true;
  const { data, error, isValidating, mutate } = useSWR(
    required && walletId
      ? earnQueryKeys.depositEligibility(workspace?.selectedProjectId, strategy.id, walletId)
      : null,
    ([, , strategyId, walletId]) =>
      earnDashboardClient.depositEligibility({ strategyId, walletId }),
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
