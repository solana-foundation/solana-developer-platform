"use client";

import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { EARN_OPERATION_WATCH_WINDOW_MS } from "@/lib/earn-operation-observer";
import { useEarnOperation } from "@/lib/earn-operations";
import { useClientNow } from "@/lib/use-client-now";
import { earnDepositOutcome, earnWithdrawOutcome } from "./earn-section-outcome";
import { type EarnSubmissionToast, earnSubmissionToast } from "./earn-submission-toast";
import {
  type EarnSubmission,
  earnSubmissionToastId,
  endEarnSubmission,
  markEarnSubmissionMoving,
} from "./earn-submissions";

/** How long sonner shows a toast that ends a watch: the toaster's own default. */
const SETTLED_TOAST_MS = 4_200;

/** How often the watch reads the clock, which closes a custody approval at its deadline. */
const APPROVAL_CLOCK_MS = 1_000;

/** Whether the work's own watch still reads it, rather than only project-change hints. */
function useLiveWatch(): boolean {
  const [live, setLive] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setLive(false), EARN_OPERATION_WATCH_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return live;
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

function showToast(id: string, shown: EarnSubmissionToast, onDismiss: () => void): void {
  const { action } = shown;
  const options = {
    id,
    description: toastDescription(shown),
    // A toast that waits stays until it is updated or closed; one that ends a watch times out.
    duration: shown.final ? SETTLED_TOAST_MS : Number.POSITIVE_INFINITY,
    action: action
      ? {
          label: action.label,
          onClick: () => {
            window.open(action.href, "_blank", "noopener,noreferrer");
          },
        }
      : undefined,
    onDismiss,
  };
  if (shown.kind === "loading") toast.loading(shown.title, options);
  else toast[shown.kind](shown.title, options);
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
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const now = useClientNow(APPROVAL_CLOCK_MS);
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
  const live = useLiveWatch();
  // The error the record reads as "Status could not be refreshed": the observer stopped reading
  // the work, or its reads fail.
  const readFailed = Boolean(error);
  const observed = operation ?? accepted;
  const context = { ...submission.names, locale, t };
  const outcome =
    accepted.intent.kind === "earn.deposit"
      ? earnDepositOutcome(observed, context)
      : earnWithdrawOutcome(observed, context);
  const shown =
    outcome === undefined
      ? undefined
      : earnSubmissionToast(observed, outcome, { live, readFailed, now }, { t, locale, timeZone });
  const lastShown = useRef<string | null>(null);
  // `shown` is rebuilt every render; its words decide whether sonner hears of it again.
  const shownKey = shown === undefined ? null : JSON.stringify(shown);
  const sync = useEffectEvent((away: boolean, key: string | null) => {
    if (away || shown === undefined) {
      toast.dismiss(toastId);
      endEarnSubmission(operationId);
      return;
    }
    markEarnSubmissionMoving(operationId, shown.kind === "loading");
    if (lastShown.current !== key) {
      lastShown.current = key;
      showToast(toastId, shown, () => endEarnSubmission(operationId));
    }
    if (shown.final) endEarnSubmission(operationId);
  });
  useEffect(() => {
    sync(elsewhere, shownKey);
  }, [elsewhere, shownKey]);

  return null;
}
