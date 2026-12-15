"use client";

import {
  isAwaitingSubmission,
  isSdpProgressOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { ExternalLinkIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect } from "react";
import { StateBand, type StateBandTone } from "@/components/refresh-record";
import { useTranslations } from "@/i18n/provider";
import { isEarnOperationTerminal } from "@/lib/earn-operations";
import { explorerTxUrl } from "@/lib/explorer";
import {
  CustodyApprovalPrompt,
  EarnOperationStatus,
  EarnPendingDot,
  useEarnOperationReview,
} from "./earn-operation-review";
import { reviewButtonState } from "./earn-review-rules";
import { usePreparedOperation } from "./use-earn-prepared-operation";

/**
 * What a deposit and a withdrawal section share: where the section stands, the operation it
 * prepares in place and keeps current, how it reports the work once submitted, and its action
 * row. The sections draw their own fields, terms and outcome copy (`earn-deposit-section.tsx`,
 * `earn-withdraw-section.tsx`).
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
 * How submitted work stands, as the design's progress words it: under way, landed (or, for a
 * queued request, recorded), failed, or ended with nothing moved.
 */
type EarnSectionOutcomeTone = "pending" | "landed" | "failed" | "ended";

/** The submitted work's outcome: its tone, a title such as "Deposit confirmed", and its line. */
export interface EarnSectionOutcome {
  readonly tone: EarnSectionOutcomeTone;
  readonly title: string;
  readonly note?: string;
}

const OUTCOME_BAND_TONES = {
  pending: "info",
  landed: "ok",
  failed: "error",
  ended: "neutral",
} as const satisfies Record<EarnSectionOutcomeTone, StateBandTone>;

/**
 * A section's operation: prepared in place on Review, then kept current from the shared feed, its
 * custody terms renewed while they show. Before anything is prepared the section has no
 * operation, so its fields stay mounted from the first step to the last.
 *
 * @param onUpdated - Takes each operation prepared or observed, for the shared feed and the
 *   holdings a settlement changes.
 * @param initial - An operation already prepared that the section adopts, such as a route choice
 *   Needs action names.
 * @param onPendingChange - Told while a request is in flight, so the page holds the controls that
 *   open or close sections too.
 * @returns The preparation, the review that acts on it and the step they put the section on.
 */
export function useEarnSectionOperation(
  onUpdated: ((operation: Operation) => void) | undefined,
  initial?: Operation,
  onPendingChange?: (pending: boolean) => void
) {
  const preparation = usePreparedOperation(onUpdated, initial);
  const review = useEarnOperationReview(preparation.prepared, {
    onUpdated: preparation.update,
    foreground: true,
    reviewVisible: true,
  });
  const operation = preparation.prepared === undefined ? undefined : review.operation;
  const step = earnSectionStep(operation);
  const submitted = step === "progress" || step === "done";
  const pending = preparation.busy || review.busy;
  useReportPending(pending, onPendingChange);
  return {
    ...preparation,
    review,
    operation,
    step,
    /** Submitted: the section reports the work in its outcome, in the form's place. */
    submitted,
    /**
     * A request is in flight: SDP prepares, answers a press or renews the terms under review.
     * Every control that changes the section waits for it.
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
 * submitted: Done when the work landed, else Close, while it carries on or after it ended. Cancel
 * and Close only close the section, and wait while a request is in flight; a preparation left on
 * review moves nothing.
 *
 * @param props.section - The section's operation (`useEarnSectionOperation`).
 * @param props.submitLabel - What the submission says it does, such as "Withdraw 100 USDC".
 * @param props.submitBlocked - Holds the submission while something it rests on still reads.
 * @param props.reviewBlocked - Holds Review while the fields cannot be prepared.
 * @param props.outcome - The submitted work's outcome, which picks Done or Close.
 * @param props.onClose - Closes the section.
 */
export function EarnSectionActions({
  section,
  submitLabel,
  submitBlocked = false,
  reviewBlocked = false,
  outcome,
  onClose,
}: {
  section: EarnSectionOperation;
  submitLabel: string;
  submitBlocked?: boolean;
  reviewBlocked?: boolean;
  outcome?: EarnSectionOutcome;
  onClose: () => void;
}) {
  const t = useTranslations();
  const { busy, operation, pending, review, step } = section;
  if (step === "details" || operation === undefined) {
    return (
      <>
        {/* Review submits the form, so Enter in a field prepares; nothing it does moves money. */}
        <Button disabled={reviewBlocked} loading={busy} size="sm" type="submit">
          {t("DashboardEarn.core.review")}
        </Button>
        <EarnSectionClose
          disabled={pending}
          label={t("DashboardEarn.core.cancel")}
          onClose={onClose}
          variant="ghost"
        />
      </>
    );
  }
  if (section.submitted) {
    return (
      <EarnSectionClose
        disabled={pending}
        label={t(
          outcome?.tone === "landed" ? "DashboardEarn.core.done" : "DashboardEarn.core.close"
        )}
        onClose={onClose}
        variant="outline"
      />
    );
  }
  const nextAction = operation.nextAction;
  const buttons = reviewButtonState(review.renewalStage, review.busy, review.expired);
  const submits = nextAction?.type === "submit";
  return (
    <>
      {submits ? (
        // Money moves only on this press: a button of its own, never the form's Enter.
        <Button
          disabled={buttons.submitDisabled || submitBlocked}
          loading={buttons.submitLoading}
          onClick={() => void review.act("submit")}
          size="sm"
          type="button"
        >
          {submitLabel}
        </Button>
      ) : null}
      {nextAction?.type === "refresh" || buttons.offerRetry ? (
        <Button
          disabled={review.busy}
          onClick={() => void review.act("refresh")}
          size="sm"
          type="button"
          variant={submits ? "outline" : "default"}
        >
          {t("DashboardEarn.core.refreshTerms")}
        </Button>
      ) : null}
      <EarnSectionClose
        disabled={pending}
        label={t("DashboardEarn.core.cancel")}
        onClose={onClose}
        variant="ghost"
      />
    </>
  );
}

function EarnSectionClose({
  disabled,
  label,
  onClose,
  variant,
}: {
  disabled: boolean;
  label: string;
  onClose: () => void;
  variant: "outline" | "ghost";
}) {
  return (
    <Button disabled={disabled} onClick={onClose} size="sm" type="button" variant={variant}>
      {label}
    </Button>
  );
}

/**
 * What the operation reports under review, between the terms and the actions: whatever waits on
 * someone (a wallet signature, the provider), terms that lapsed, and errors. Polite, so each
 * change is read out. Empty, it takes no room. Once submitted, the outcome reports instead.
 *
 * @param props.section - The section's operation (`useEarnSectionOperation`).
 */
export function EarnSectionStatus({ section }: { section: EarnSectionOperation }) {
  const t = useTranslations();
  const { operation, review } = section;
  if (operation === undefined) return null;
  return (
    <div aria-live="polite" className="flex flex-col gap-4 empty:hidden" data-earn-section-status>
      <EarnOperationStatus expired={review.expired} operation={operation} />
      {operation.error ? <Callout variant="danger">{operation.error.message}</Callout> : null}
      {review.error ? <Callout variant="danger">{review.error}</Callout> : null}
      {review.readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
    </div>
  );
}

function outcomeFeedback(
  operation: Operation,
  outcome: EarnSectionOutcome,
  t: ReturnType<typeof useTranslations>
) {
  const { nextAction } = operation;
  const fallback = { note: outcome.note, approval: null };
  if (outcome.tone !== "pending" || nextAction === null) return fallback;
  switch (nextAction.type) {
    case "sign_in_provider":
      return { note: null, approval: nextAction };
    case "sign_transaction":
      return { note: t("DashboardEarn.core.walletSignature"), approval: null };
    case "wait":
      // A payout or deposit note would imply that dispatch already succeeded.
      if (operation.error !== null || isAwaitingSubmission(operation.status))
        return { note: nextAction.reason, approval: null };
      return fallback;
    case "submit":
    case "refresh":
    case "select_option":
      return fallback;
    default: {
      const exhaustive: never = nextAction;
      return exhaustive;
    }
  }
}

/**
 * The submitted work, in the form's place: a band in the outcome's tone with its title and line,
 * the dot of work under way while it moves, and View transaction once it lands. Where the work
 * waits on a person, the band says what: the custody provider's own instructions with a link to
 * it, or the wallet signature it needs. It takes focus as it appears, since the button pressed
 * has gone, and it is polite, so the outcome is read out when it lands.
 *
 * @param props.section - The section's operation (`useEarnSectionOperation`).
 * @param props.outcome - The outcome's tone and copy, which each section words.
 */
export function EarnSectionResult({
  section,
  outcome,
}: {
  section: EarnSectionOperation;
  outcome: EarnSectionOutcome;
}) {
  const t = useTranslations();
  const takeFocus = useCallback((node: HTMLDivElement | null) => {
    node?.focus({ preventScroll: true });
  }, []);
  const { operation, review } = section;
  if (operation === undefined) return null;
  const pending = outcome.tone === "pending";
  const { note, approval } = outcomeFeedback(operation, outcome, t);
  let action: ReactNode;
  if (outcome.tone === "landed" && operation.result?.signature) {
    action = (
      <OutcomeLink
        href={explorerTxUrl(
          operation.result.signature,
          CLUSTER_BY_SDP_ENVIRONMENT[operation.environment]
        )}
      >
        {t("DashboardEarn.core.viewTransaction")}
      </OutcomeLink>
    );
  }
  return (
    <div
      aria-live="polite"
      className="flex flex-col gap-4 rounded-card outline-none"
      data-earn-section-outcome={outcome.tone}
      ref={takeFocus}
      tabIndex={-1}
    >
      <StateBand
        action={action}
        glyph={
          pending ? (
            <span className="flex size-4 items-center justify-center">
              <EarnPendingDot live={isSdpProgressOperationStatus(operation.status)} />
            </span>
          ) : undefined
        }
        state={outcome.title}
        tone={OUTCOME_BAND_TONES[outcome.tone]}
      >
        {note}
      </StateBand>
      {approval && <CustodyApprovalPrompt action={approval} />}
      {pending && operation.error ? (
        <Callout variant="warning">{operation.error.message}</Callout>
      ) : null}
      {review.error ? <Callout variant="danger">{review.error}</Callout> : null}
      {review.readError ? (
        <Callout variant="warning">{t("DashboardEarn.core.refreshFailed")}</Callout>
      ) : null}
    </div>
  );
}

/** A link the outcome offers, out to the explorer, in a new tab. */
function OutcomeLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild size="sm" variant="outline">
      <a href={href} rel="noopener noreferrer" target="_blank">
        {children}
        <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
      </a>
    </Button>
  );
}
