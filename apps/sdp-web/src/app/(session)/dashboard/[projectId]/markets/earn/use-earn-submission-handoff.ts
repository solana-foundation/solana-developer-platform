"use client";

import { useEffect, useEffectEvent } from "react";
import { useProjectId } from "@/lib/use-dashboard-project";
import { isEarnSubmissionMoving } from "./earn-submission-toast";
import { announceEarnSubmission, type EarnSubmissionNames } from "./earn-submissions";
import type { EarnSectionOperation } from "./earn-transaction-section";

/**
 * Hands a section's work to its toast once SDP accepts it, then closes the section, as the
 * design's panel closes on its confirm press; the toast follows the work from there, on any page
 * (`earn-submission-toasts.tsx`). Accepted means the operation left `prepared`: a refused submit,
 * or one whose answer was lost, keeps the section open with its error and its retry.
 *
 * @param section - The section's operation (`useEarnSectionOperation`).
 * @param names - What the toast names: the strategy, its provider and the wallet.
 * @param onClose - Closes the section, which hands focus back to the control that opened it.
 */
export function useEarnSubmissionHandoff(
  section: EarnSectionOperation,
  names: EarnSubmissionNames,
  onClose: () => void
): void {
  const projectId = useProjectId();
  const acceptedId = section.submitted ? section.operation?.id : undefined;
  const handOff = useEffectEvent((operationId: string) => {
    const { operation } = section;
    if (operation?.id !== operationId) return;
    announceEarnSubmission({
      projectId,
      operation,
      names,
      moving: isEarnSubmissionMoving(operation),
    });
    onClose();
  });
  useEffect(() => {
    if (acceptedId !== undefined) handOff(acceptedId);
  }, [acceptedId]);
}
