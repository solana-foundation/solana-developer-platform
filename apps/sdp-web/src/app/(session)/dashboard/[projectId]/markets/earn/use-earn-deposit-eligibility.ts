"use client";

import type { EarnStrategyWithCapabilities } from "@sdp/types/earn-core";
import {
  EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS,
  EARN_DEPOSIT_INELIGIBLE,
  type EarnDepositEligibility,
  type EarnDepositEligibilityStatus,
  isEarnDepositReviewAllowed,
  isEarnDepositSwapRefusal,
} from "@sdp/types/earn-deposit-eligibility";
import { useState } from "react";
import useSWR from "swr";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { EarnApiError } from "@/lib/earn-client";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { earnQueryKeys } from "./earn-query-key";

/** Map one live read onto the shared preflight states, in gate order. */
function depositEligibilityStatus(
  required: boolean,
  walletId: string | undefined,
  data: EarnDepositEligibility | undefined,
  checkFailed: boolean
): EarnDepositEligibilityStatus {
  if (!required) return "not_required";
  if (!walletId) return "select_wallet";
  if (checkFailed) return "unavailable";
  if (!data) return "checking";
  if (data.restriction === "fund_frozen") return "fund_frozen";
  return data.eligible ? "approved" : "not_approved";
}

/**
 * An in-flight recheck retains the last verdict for this key; a changed wallet
 * never inherits it, and a failed recheck drops approval.
 */
export function useEarnDepositEligibility(
  strategy: Pick<EarnStrategyWithCapabilities, "id" | "capabilities">,
  walletId: string | undefined,
  candidates: readonly string[] = [],
  reviewing = false
) {
  const projectId = useOptionalDashboardWorkspace()?.selectedProjectId;
  const required = !reviewing && strategy.capabilities.depositEligibilityOnboarding != null;
  const requested = candidates.length > 0 ? candidates.join(",") : undefined;
  const { data, error, mutate } = useSWR(
    walletId && (required || requested)
      ? earnQueryKeys.depositEligibility(projectId, strategy.id, walletId, requested)
      : null,
    ([, , strategyId, walletId, swapMints]) =>
      earnDashboardClient.depositEligibility({ strategyId, walletId, swapMints }),
    {
      // Dashboard readers normally retain the previous key's data.
      keepPreviousData: false,
      // Keep available edits visible without polling over prepared terms.
      isPaused: () => reviewing,
      refreshInterval: EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS,
      // SWR skips interval polls after an error. Keep its exponential backoff
      // active so an open picker can recover without a focus event.
      errorRetryCount: Infinity,
    }
  );
  const status = depositEligibilityStatus(required, walletId, data, Boolean(error));
  const confirmedMints = !error && data?.eligible ? data.swapMints : undefined;
  const checkingSwapMints = Boolean(walletId && requested && !data && !error);
  const [last, setLast] = useState({
    projectId,
    strategyId: strategy.id,
    walletId,
    swapMints: confirmedMints,
  });
  const sameWallet =
    last.projectId === projectId && last.strategyId === strategy.id && last.walletId === walletId;
  // A new candidate list has its own SWR key. Keep this wallet's choices on
  // screen while it loads, but only the current key can authorize Review.
  const swapMints = checkingSwapMints && sameWallet ? last.swapMints : confirmedMints;
  if (!sameWallet || swapMints !== last.swapMints) {
    setLast({ projectId, strategyId: strategy.id, walletId, swapMints });
  }

  async function recheckOnRefusal(caught: EarnApiError, mint?: string): Promise<boolean> {
    // The full transaction can rule out a route that passed the pair check.
    // Keep the API's reason visible and drop only that choice until the next read.
    if (mint && caught.status === 400 && isEarnDepositSwapRefusal(caught.details?.reason)) {
      await mutate(
        (current) =>
          current && { ...current, swapMints: current.swapMints?.filter((item) => item !== mint) },
        { revalidate: false }
      );
      return false;
    }
    if (
      !required ||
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
    swapMints: swapMints ?? [],
    checkingSwapMints,
    reviewAllowed: isEarnDepositReviewAllowed(status),
    recheckOnRefusal,
    // The bound mutate never rejects; SWR owns the error state.
    refresh: () => mutate(),
  };
}
