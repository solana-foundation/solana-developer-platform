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

/** Retain funded choices for the same wallet while their route checks are inconclusive. */
function useDepositSwapChoices(
  key: ReturnType<typeof earnQueryKeys.depositEligibility> | null,
  candidates: readonly string[],
  data: Awaited<ReturnType<typeof earnDashboardClient.depositEligibility>> | undefined,
  failed: boolean
) {
  const [, projectId, strategyId, walletId] = key ?? [];
  const confirmedSwapMints = data?.eligible ? (data.swapMints ?? []) : [];
  const confirmed = new Set(confirmedSwapMints);
  const unverified = new Set(data?.eligible ? data.unverifiedSwapMints : undefined);
  const [last, setLast] = useState({
    projectId,
    strategyId,
    walletId,
    swapMints: confirmedSwapMints,
  });
  const sameWallet =
    last.projectId === projectId && last.strategyId === strategyId && last.walletId === walletId;
  // SWR retains the last response when a poll fails. That response can keep
  // choices visible, but Review needs a verified mint from a successful read.
  const previouslyOffered = new Set(last.swapMints);
  const swapMints = candidates.filter(
    (mint) =>
      confirmed.has(mint) ||
      (sameWallet && previouslyOffered.has(mint) && (data === undefined || unverified.has(mint)))
  );
  if (
    !sameWallet ||
    swapMints.length !== last.swapMints.length ||
    swapMints.some((mint, index) => mint !== last.swapMints[index])
  ) {
    setLast({ projectId, strategyId, walletId, swapMints });
  }
  return { swapMints, confirmedSwapMints: failed ? [] : confirmedSwapMints };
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
  const key =
    walletId && (required || requested)
      ? earnQueryKeys.depositEligibility(projectId, strategy.id, walletId, requested)
      : null;
  const { data, error, mutate } = useSWR(
    key,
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
  const failed = Boolean(error);
  const status = depositEligibilityStatus(required, walletId, data, failed);
  const swapChoices = useDepositSwapChoices(key, candidates, data, failed);

  async function recheckOnRefusal(caught: EarnApiError, mint?: string): Promise<boolean> {
    // The full transaction can rule out a route that passed the pair check.
    // Keep the API's reason visible and drop only that choice until the next read.
    if (mint && caught.status === 400 && isEarnDepositSwapRefusal(caught.details?.reason)) {
      await mutate(
        (current) =>
          current && {
            ...current,
            swapMints: current.swapMints?.filter((item) => item !== mint),
            unverifiedSwapMints: current.unverifiedSwapMints?.filter((item) => item !== mint),
          },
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
    swapMints: swapChoices.swapMints,
    canReview(swapMint?: string): boolean {
      return (
        isEarnDepositReviewAllowed(status) &&
        (swapMint === undefined || swapChoices.confirmedSwapMints.includes(swapMint))
      );
    },
    recheckOnRefusal,
    // The bound mutate never rejects; SWR owns the error state.
    refresh: () => mutate(),
  };
}
