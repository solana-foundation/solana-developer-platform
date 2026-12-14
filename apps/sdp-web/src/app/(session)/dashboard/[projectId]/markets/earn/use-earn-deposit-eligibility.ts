"use client";

import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import {
  EARN_DEPOSIT_INELIGIBLE,
  type EarnDepositEligibility,
  type EarnDepositEligibilityStatus,
  isEarnDepositReviewAllowed,
} from "@sdp/types/earn-deposit-eligibility";
import useSWR from "swr";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnQueryKeys } from "./earn-query-key";

const EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS = 30_000;

/** Map one live read onto the shared preflight states, in gate order. */
function depositEligibilityStatus(
  required: boolean,
  walletId: string | undefined,
  data: EarnDepositEligibility | undefined,
  error: unknown
): EarnDepositEligibilityStatus {
  if (!required) return "not_required";
  if (!walletId) return "select_wallet";
  if (error) return "unavailable";
  if (!data) return "checking";
  if (data.restriction === "fund_frozen") return "fund_frozen";
  return data.eligible ? "approved" : "not_approved";
}

/**
 * An in-flight recheck retains the last verdict for this key; a changed wallet
 * never inherits it, and a failed recheck drops approval.
 */
export function useEarnDepositEligibility(
  strategy: Pick<EarnStrategyWithCapabilities, "id" | "capabilities"> | undefined,
  walletId: string | undefined
) {
  const workspace = useOptionalDashboardWorkspace();
  const required =
    strategy !== undefined && strategy.capabilities.depositEligibilityOnboarding != null;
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
      // A failed poll leaves the key errored, which halts interval polling, so
      // retry once instead of waiting for the user's next Check again.
      errorRetryCount: 1,
    }
  );
  const status = depositEligibilityStatus(required, walletId, data, error);

  async function recheckOnRefusal(caught: unknown): Promise<boolean> {
    if (
      !required ||
      !(caught instanceof EarnApiError) ||
      caught.status !== 409 ||
      caught.code !== "CONFLICT" ||
      caught.details?.reason !== EARN_DEPOSIT_INELIGIBLE
    )
      return false;

    // Preparation invalidated the last approval. Only the scoped wallet read
    // can explain the refusal, and a failed recheck must keep Review closed.
    await mutate(undefined, { revalidate: false });
    const verdict = await mutate();
    return !verdict?.eligible;
  }

  return {
    status,
    reviewAllowed: isEarnDepositReviewAllowed(status),
    recheckOnRefusal,
    // The bound mutate never rejects; SWR owns the error state.
    refresh: () => mutate(),
  };
}
