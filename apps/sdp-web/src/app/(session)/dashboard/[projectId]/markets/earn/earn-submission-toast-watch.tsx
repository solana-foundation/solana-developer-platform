"use client";

import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { type ExternalToast, toast } from "sonner";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { EARN_OPERATION_WATCH_WINDOW_MS } from "@/lib/earn-operation-observer";
import { useEarnOperation } from "@/lib/earn-operations";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useCustodyApprovalWindow } from "./earn-custody-approval";
import { earnDepositOutcome, earnWithdrawOutcome } from "./earn-section-outcome";
import {
  type EarnSubmissionToast,
  type EarnSubmissionWatch,
  earnSubmissionToast,
} from "./earn-submission-toast";
import {
  type EarnSubmission,
  earnSubmissionToastId,
  endEarnSubmission,
  markEarnSubmissionMoving,
} from "./earn-submissions";

/** The watch cools once its polling window ends. A failed read takes precedence at either stage. */
function useWatchStatus(readFailed: boolean): EarnSubmissionWatch["status"] {
  const [stage, setStage] = useState<"live" | "cold">("live");
  useEffect(() => {
    const timer = window.setTimeout(() => setStage("cold"), EARN_OPERATION_WATCH_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return readFailed ? "unavailable" : stage;
}

/** The note under the toast's title, and its second line on one of its own. */
function toastDescription({ note, detail }: EarnSubmissionToast): ReactNode {
  if (detail === undefined) return note;
  return (
    <>
      <p>{note}</p>
      <p>{detail}</p>
    </>
  );
}

function showToast(
  id: string,
  shown: EarnSubmissionToast,
  onDismiss: () => void,
  navigate: (href: string) => void
): void {
  const { action } = shown;
  const options: ExternalToast = {
    id,
    description: toastDescription(shown),
    // Sonner merges updates by id. Clear the previous Infinity to inherit the toaster timer.
    duration: shown.stage === "final" ? undefined : Number.POSITIVE_INFINITY,
    action: action
      ? {
          label: action.label,
          onClick: (event) => {
            if (shown.stage !== "final") event.preventDefault();
            if (action.internal) navigate(action.href);
            else window.open(action.href, "_blank", "noopener,noreferrer");
          },
        }
      : undefined,
    onDismiss,
  };
  const stage = shown.stage;
  switch (stage) {
    case "moving":
      toast.loading(shown.title, options);
      break;
    case "waiting":
      toast.info(shown.title, options);
      break;
    case "attention":
      toast.warning(shown.title, options);
      break;
    case "final":
      toast[shown.kind](shown.title, options);
      break;
    default: {
      const exhaustive: never = stage;
      throw new Error(`Unknown Earn toast stage: ${exhaustive}`);
    }
  }
}

/**
 * One submission's toast, kept current from the shared operations feed: the observer's batch and
 * the tab's change stream, which this watch retains like an open review does, so it adds no read
 * of its own. It loads while SDP moves the work, says what it waits on, and ends with how the work
 * landed; once the observer stops reading the work, it stops loading and says so. A custody
 * approval closes at its deadline by the browser's clock, which runs on once the reads stop.
 * Leaving the project, or dismissing the toast, ends the watch quietly.
 *
 * @param props.submission - The accepted work and the names its toast uses.
 * @param props.projectId - The project the tab shows now.
 */
export function EarnSubmissionToastWatch({
  submission,
  projectId,
}: {
  submission: EarnSubmission;
  projectId: string;
}) {
  const router = useRouter();
  const href = useProjectHref();
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const accepted = submission.operation;
  const operationId = accepted.id;
  const toastId = earnSubmissionToastId(operationId);
  const elsewhere = submission.projectId !== projectId;
  const { operation, error } = useEarnOperation(
    elsewhere ? undefined : operationId,
    accepted,
    undefined,
    !elsewhere
  );
  const status = useWatchStatus(Boolean(error));
  const observed = operation ?? accepted;
  const context = { ...submission.names, locale, t };
  const outcome =
    accepted.intent.kind === "earn.deposit"
      ? earnDepositOutcome(observed, context)
      : earnWithdrawOutcome(observed, context);
  const approvalWindow = useCustodyApprovalWindow(
    !elsewhere && outcome?.tone === "pending" && observed.nextAction?.type === "sign_in_provider"
      ? observed.nextAction.expiresAt
      : undefined
  );
  const shown =
    outcome === undefined
      ? undefined
      : earnSubmissionToast(observed, outcome, { status, approvalWindow }, { t, locale, timeZone });
  const lastShown = useRef<string | null>(null);
  // `shown` is rebuilt every render; its words decide whether sonner hears of it again.
  const shownKey = shown === undefined ? null : JSON.stringify(shown);
  const sync = useEffectEvent((away: boolean, key: string | null) => {
    if (away || shown === undefined) {
      toast.dismiss(toastId);
      endEarnSubmission(operationId);
      return;
    }
    markEarnSubmissionMoving(operationId, shown.stage === "moving");
    if (lastShown.current !== key) {
      lastShown.current = key;
      showToast(
        toastId,
        shown,
        () => endEarnSubmission(operationId),
        (path) => router.push(href(path))
      );
    }
    if (shown.stage === "final") endEarnSubmission(operationId);
  });
  useEffect(() => {
    sync(elsewhere, shownKey);
  }, [elsewhere, shownKey]);

  return null;
}
