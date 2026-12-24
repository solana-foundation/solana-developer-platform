import { isSdpProgressOperationStatus, type Operation } from "@sdp/types/operations";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { EARN_POSITION_PARAM, earnTabHref } from "@/lib/earn-routes";
import { explorerTxUrl } from "@/lib/explorer";
import {
  type ApprovalFormat,
  type ApprovalWindow,
  custodyApprovalView,
} from "./earn-custody-approval";
import { errorUnderWay, movementSettlement } from "./earn-movement-status";
import type { EarnSectionOutcome } from "./earn-transaction-section";

/**
 * A submitted deposit's or withdrawal's toast, worded by `earn-section-outcome.ts`: Depositing,
 * loading while SDP moves it, then Deposited with View transaction once it lands, or how it ended
 * otherwise.
 */

type ToastStage =
  | { readonly stage: "moving" }
  | { readonly stage: "waiting" }
  | { readonly stage: "attention" }
  | { readonly stage: "final"; readonly kind: "success" | "info" | "warning" | "error" };

export type EarnSubmissionToast = ToastStage & {
  readonly title: string;
  readonly note: string | undefined;
  /** A second line under the note: an approval's deadline, or the wait an error leaves running. */
  readonly detail: string | undefined;
  /** Position links open in the current project. Custody and explorer links open externally. */
  readonly action:
    | { readonly label: string; readonly href: string; readonly internal?: true }
    | undefined;
};

/** The observer's availability and the provider approval window on this read. */
export interface EarnSubmissionWatch {
  readonly status: "live" | "cold" | "unavailable";
  readonly approvalWindow: ApprovalWindow;
}

const FINAL_KINDS = {
  landed: "success",
  recorded: "info",
  failed: "error",
  ended: "warning",
} as const satisfies Record<
  Exclude<EarnSectionOutcome["tone"], "pending">,
  Extract<ToastStage, { stage: "final" }>["kind"]
>;

/**
 * Whether SDP's own pipeline is moving the work: queued, awaiting its custody signature or
 * confirming, with no error to report, and not waiting on a person to approve or sign it
 * elsewhere.
 *
 * @param operation - The submission's operation, as last observed.
 * @returns Whether its toast loads and the record's verb for it spins.
 */
export function isEarnSubmissionMoving(operation: Operation): boolean {
  const next = operation.nextAction?.type;
  return (
    isSdpProgressOperationStatus(operation.status) &&
    errorUnderWay(operation) === null &&
    next !== "sign_in_provider" &&
    next !== "sign_transaction"
  );
}

/** What the last toast opens: the position a cancellation restored, else its transaction. */
function finalAction(
  operation: Operation,
  { tone }: EarnSectionOutcome,
  t: ApprovalFormat["t"]
): EarnSubmissionToast["action"] {
  if (operation.intent.kind === "earn.withdraw" && movementSettlement(operation) === "returned") {
    const position = operation.result?.positionId ?? operation.intent.positionId;
    return {
      label: t("DashboardEarn.core.viewPosition"),
      href: earnTabHref("strategies", { [EARN_POSITION_PARAM]: position }),
      internal: true,
    };
  }
  const sent = tone === "landed" || tone === "recorded";
  const signature = sent ? operation.result?.signature : undefined;
  if (!signature) return undefined;
  return {
    label: t("DashboardEarn.core.viewTransaction"),
    href: explorerTxUrl(signature, CLUSTER_BY_SDP_ENVIRONMENT[operation.environment]),
  };
}

/**
 * The toast for a submission as it stands. It loads only while SDP's own pipeline moves the work
 * and its watch is live; waiting on a person (a custody approval, a wallet signature) or on the
 * provider, or once the watch has gone cold, it says the same in a toast that stays until it is
 * updated or dismissed, since a loading toast can be neither closed nor timed out. An error on
 * work that still runs warns over the wait it leaves. Otherwise, once its reads stop or fail, it
 * says the status could not be refreshed, as the record does.
 *
 * @param operation - The submission's operation, as last observed.
 * @param outcome - Its outcome (`earnSubmissionOutcome`).
 * @param watch - How its watch reads it now.
 * @param format - The viewer's messages, locale and time zone.
 * @returns The toast to show.
 */
export function earnSubmissionToast(
  operation: Operation,
  outcome: EarnSectionOutcome,
  watch: EarnSubmissionWatch,
  format: ApprovalFormat
): EarnSubmissionToast {
  const { t } = format;
  const { title, note } = outcome;
  if (outcome.tone !== "pending") {
    return {
      stage: "final",
      kind: FINAL_KINDS[outcome.tone],
      title,
      note,
      detail: undefined,
      action: finalAction(operation, outcome, t),
    };
  }
  const waiting = { title, detail: undefined, action: undefined };
  const { nextAction: next } = operation;
  const error = errorUnderWay(operation);
  let reason: string | undefined;
  switch (next?.type) {
    case "sign_in_provider": {
      const { stage, ...approval } = custodyApprovalView(next, watch.approvalWindow, format);
      return { stage: stage === "closed" ? "attention" : "waiting", title, ...approval };
    }
    case "sign_transaction":
      return { ...waiting, stage: "waiting", note: t("DashboardEarn.core.walletSignature") };
    case "wait":
      reason = next.reason;
      break;
    case "submit":
    case "refresh":
    case undefined:
      break;
    default: {
      const exhaustive: never = next;
      return exhaustive;
    }
  }
  if (error !== null) {
    return { ...waiting, stage: "attention", note: error.message, detail: reason };
  }
  if (watch.status === "unavailable") {
    return { ...waiting, stage: "attention", note: t("DashboardEarn.core.refreshFailed") };
  }
  return {
    ...waiting,
    stage: watch.status === "live" && isEarnSubmissionMoving(operation) ? "moving" : "waiting",
    note,
  };
}
