"use client";

import type { Operation } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { useEffect } from "react";
import { useTranslations } from "@/i18n/provider";
import { isEarnOperationTerminal } from "@/lib/earn-operations";
import {
  EarnOperationStatus,
  EarnReviewButton,
  useEarnOperationReview,
} from "./earn-operation-review";
import { reviewButtonState } from "./earn-review-rules";
import { useEarnTermsFocus } from "./earn-section-focus";
import { usePreparedOperation } from "./use-earn-prepared-operation";

/**
 * What the deposit, withdraw and cancel sections share: where the section stands, the operation
 * it prepares in place and keeps current, and its action row. Once SDP accepts the work the
 * section closes and a toast reports it (`use-earn-submission-handoff.ts`). The sections draw
 * their own fields and terms (`earn-deposit-section.tsx`, `earn-withdraw-section.tsx`,
 * `earn-cancel-section.tsx`).
 */

/**
 * Where a section stands: what it takes, the terms SDP quoted for review, work SDP accepted and is
 * carrying out, or how it ended.
 */
export type EarnSectionStep = "details" | "review" | "progress" | "done";

/**
 * The step an operation puts a section on.
 *
 * @param operation - The operation the section holds, once prepared.
 * @returns The step.
 */
function earnSectionStep(operation: Operation | undefined): EarnSectionStep {
  if (operation === undefined) return "details";
  if (isEarnOperationTerminal(operation)) return "done";
  return operation.status === "prepared" ? "review" : "progress";
}

/**
 * How submitted work stands: under way, recorded with the provider that pays it later, landed,
 * failed, or ended with nothing moved.
 */
type EarnSectionOutcomeTone = "pending" | "recorded" | "landed" | "failed" | "ended";

/** The submitted work's outcome: its tone, its status word and the line under it. */
export interface EarnSectionOutcome {
  readonly tone: EarnSectionOutcomeTone;
  readonly title: string;
  readonly note?: string;
}

/**
 * A section's operation: prepared in place on Review, then kept current from the shared feed, its
 * custody terms renewed while they show. Before anything is prepared the section has no
 * operation, so its fields stay mounted from the first step to the last.
 *
 * @param onUpdated - Takes each operation prepared or observed, for the shared feed and the
 *   holdings a settlement changes.
 * @param onPendingChange - Told while a request is in flight, so the page holds the controls that
 *   open or close sections too.
 * @returns The preparation, the review that acts on it and the step they put the section on.
 */
export function useEarnSectionOperation(
  onUpdated: ((operation: Operation) => void) | undefined,
  onPendingChange?: (pending: boolean) => void
) {
  const preparation = usePreparedOperation(onUpdated);
  const review = useEarnOperationReview(preparation.prepared, {
    onUpdated: preparation.update,
    foreground: true,
    reviewVisible: true,
  });
  const operation = preparation.prepared === undefined ? undefined : review.operation;
  const step = earnSectionStep(operation);
  const submitted = step === "progress" || step === "done";
  const pending = preparation.busy || review.wait === "press";
  useReportPending(pending, onPendingChange);
  const summaryRef = useEarnTermsFocus(
    step === "review" ? `${operation?.id}:${review.answered}` : undefined
  );
  return {
    ...preparation,
    review,
    operation,
    step,
    /** The summary's list, which takes focus when a press brings its terms. */
    summaryRef,
    /** Submitted: SDP accepted the work, which the section hands to its toast as it closes. */
    submitted,
    /**
     * A request is in flight: SDP prepares, or answers a press. Every control that changes the
     * section waits for it. A renewal nobody asked for is not one: it holds only what acts on the
     * operation, and an edit under it lets the terms go, its answer with them.
     */
    pending,
    /** The fields are read-only while a request is in flight, and once the work is submitted. */
    inputsLocked: pending || submitted,
    /**
     * The fields keep what was entered: SDP holds terms prepared from them, or a request is on
     * its way. They then show what Submit sends, so a read that changes what they count in (a
     * token gone from the wallet, a position gone or no longer valued) waits until an edit lets
     * the terms go.
     */
    inputsHeld: operation !== undefined || pending,
    /** Quoted terms and refusals both describe the previous inputs. */
    edited: () => {
      if (step === "review" || preparation.failure !== undefined) preparation.drop();
    },
  };
}

/**
 * Tells the page while a section's request is in flight. The requests run in the section's own
 * hooks, so this is where the page learns of them; a section that leaves mid-request reports
 * the end of it.
 */
function useReportPending(
  pending: boolean,
  onPendingChange: ((pending: boolean) => void) | undefined
) {
  useEffect(() => {
    if (!pending || onPendingChange === undefined) return;
    // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent, react-doctor/no-pass-live-state-to-parent -- the requests run in this section's hooks, so the page can only hear of them
    onPendingChange(true);
    return () => onPendingChange(false);
  }, [onPendingChange, pending]);
}

export type EarnSectionOperation = ReturnType<typeof useEarnSectionOperation>;

/**
 * The section's action row for its step. Details: Review, which prepares, and Cancel. Review: the
 * submission under its own label, Refresh terms where the terms need renewing, and Cancel. Once
 * submitted the section closes, its submission held pressed until it has gone. Cancel only closes
 * the section, and waits while a request is in flight; a preparation left on review moves
 * nothing.
 *
 * Review and the submission are keyed apart: one button for both would keep its focus as it
 * turned into the submission, and Enter held from Review would send terms nobody has read.
 *
 * @param props.section - The section's operation (`useEarnSectionOperation`).
 * @param props.submitLabel - What the submission says it does, such as "Withdraw 100 USDC".
 * @param props.reviewBlocked - Holds Review while the fields cannot be prepared.
 * @param props.onRetry - Prepares again after a failure. Given by a section with nothing to fill
 *   in, which is no form and prepares as it opens (`useAutoPrepare`): its submission shows at
 *   once, held until the terms are in.
 * @param props.closeLabel - What closing the section says, where Cancel would read as its action.
 * @param props.onClose - Closes the section.
 */
export function EarnSectionActions({
  section,
  submitLabel,
  reviewBlocked = false,
  onRetry,
  closeLabel,
  onClose,
}: {
  section: EarnSectionOperation;
  submitLabel: string;
  reviewBlocked?: boolean;
  onRetry?: () => void;
  closeLabel?: string;
  onClose: () => void;
}) {
  const t = useTranslations();
  const { busy, operation, pending, review, step } = section;
  if (step === "details" || operation === undefined) {
    const opening = onRetry !== undefined && section.failure === undefined;
    const prepareLabel = onRetry
      ? "DashboardMarkets.strategyRecord.retry"
      : "DashboardEarn.core.review";
    return (
      <>
        {/* Review submits the form, so Enter in a field prepares; nothing it does moves money. */}
        <Button
          disabled={reviewBlocked}
          key="review"
          loading={busy || opening}
          onClick={onRetry}
          size="sm"
          type="submit"
        >
          {opening ? submitLabel : t(prepareLabel)}
        </Button>
        <EarnSectionCancel disabled={pending} label={closeLabel} onClose={onClose} />
      </>
    );
  }
  const submit = () => void review.act("submit");
  if (section.submitted) {
    // The section is closing on its way to the toast: the press stays shown as it went, on the
    // button that took it.
    return (
      <EarnReviewButton key="submit" onPress={submit} size="sm" waitsOn="press">
        {submitLabel}
      </EarnReviewButton>
    );
  }
  const nextAction = operation.nextAction;
  const buttons = reviewButtonState(review.renewalStage, review.wait, review.expired);
  const submits = nextAction?.type === "submit";
  return (
    <>
      {submits ? (
        // Money moves only on this press: a button of its own, never the form's Enter.
        <EarnReviewButton key="submit" onPress={submit} size="sm" waitsOn={buttons.submitWait}>
          {submitLabel}
        </EarnReviewButton>
      ) : null}
      {nextAction?.type === "refresh" || buttons.offerRetry ? (
        <EarnReviewButton
          onPress={() => void review.act("refresh")}
          size="sm"
          variant={submits ? "outline" : "default"}
          waitsOn={review.wait}
        >
          {t("DashboardEarn.core.refreshTerms")}
        </EarnReviewButton>
      ) : null}
      <EarnSectionCancel disabled={pending} label={closeLabel} onClose={onClose} />
    </>
  );
}

function EarnSectionCancel({
  disabled,
  label,
  onClose,
}: {
  disabled: boolean;
  label: string | undefined;
  onClose: () => void;
}) {
  const t = useTranslations();
  return (
    <Button disabled={disabled} onClick={onClose} size="sm" type="button" variant="ghost">
      {label ?? t("DashboardEarn.core.cancel")}
    </Button>
  );
}

/**
 * What the operation reports under review (`EarnOperationStatus`), between the terms and the
 * actions. Polite, so each change is read out. Empty, it takes no room. Once submitted, the toast
 * reports instead.
 *
 * @param props.section - The section's operation (`useEarnSectionOperation`).
 */
export function EarnSectionStatus({ section }: { section: EarnSectionOperation }) {
  const { operation, review } = section;
  if (operation === undefined) return null;
  return (
    <div aria-live="polite" className="flex flex-col gap-4 empty:hidden" data-earn-section-status>
      <EarnOperationStatus operation={operation} review={review} />
    </div>
  );
}
