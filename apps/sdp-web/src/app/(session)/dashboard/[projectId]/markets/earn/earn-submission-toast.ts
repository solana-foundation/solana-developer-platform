import {
  isAwaitingSubmission,
  isSdpProgressOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { EARN_POSITION_PARAM, earnTabHref } from "@/lib/earn-routes";
import { explorerTxUrl } from "@/lib/explorer";
import {
  type ApprovalFormat,
  type ApprovalWindow,
  custodyApprovalView,
} from "./earn-custody-approval";
import { movementSettlement } from "./earn-movement-status";
import type { EarnSectionOutcome } from "./earn-transaction-section";
import { cancelsRedemption } from "./earn-withdrawal-route-copy";

/**
 * A submitted deposit's or withdrawal's toast, worded by `earn-section-outcome.ts`: "Deposit of
 * 100 USDC requested" loading while SDP moves it, then "Deposit confirmed" with View transaction
 * once it lands, or how it ended otherwise.
 */

type ToastStage =
  | { readonly stage: "moving" }
  | { readonly stage: "waiting" }
  | { readonly stage: "attention" }
  | { readonly stage: "final"; readonly kind: "success" | "warning" | "error" };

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
    operation.error === null &&
    next !== "sign_in_provider" &&
    next !== "sign_transaction"
  );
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
 * @param outcome - Its outcome (`earnDepositOutcome`, `earnWithdrawOutcome`).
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
  if (outcome.tone !== "pending") {
    if (
      outcome.tone === "landed" &&
      operation.intent.kind === "earn.withdraw" &&
      movementSettlement(operation) === "returned"
    ) {
      const position = operation.result?.positionId ?? operation.intent.positionId;
      return {
        stage: "final",
        kind: "success",
        title: outcome.title,
        note: t(
          cancelsRedemption(operation)
            ? "DashboardEarn.outcome.redeemAgain"
            : "DashboardEarn.outcome.sharesReturned"
        ),
        detail: undefined,
        action: {
          label: t("DashboardEarn.core.viewPosition"),
          href: earnTabHref("strategies", { [EARN_POSITION_PARAM]: position }),
          internal: true,
        },
      };
    }
    const signature = outcome.tone === "landed" ? operation.result?.signature : undefined;
    return {
      kind: FINAL_KINDS[outcome.tone],
      title: outcome.title,
      note: outcome.note,
      detail: undefined,
      action: signature
        ? {
            label: t("DashboardEarn.core.viewTransaction"),
            href: explorerTxUrl(signature, CLUSTER_BY_SDP_ENVIRONMENT[operation.environment]),
          }
        : undefined,
      stage: "final",
    };
  }
  const waiting = { title: outcome.title, detail: undefined, action: undefined };
  const next = operation.nextAction;
  let note = outcome.note;
  if (next !== null) {
    switch (next.type) {
      case "sign_in_provider": {
        const { stage, note, detail, action } = custodyApprovalView(
          next,
          watch.approvalWindow,
          format
        );
        return {
          stage: stage === "closed" ? "attention" : "waiting",
          title: outcome.title,
          note,
          detail,
          action,
        };
      }
      case "sign_transaction":
        return { ...waiting, stage: "waiting", note: t("DashboardEarn.core.walletSignature") };
      case "wait":
        // A payout or deposit note would imply that dispatch already succeeded.
        if (operation.error !== null || isAwaitingSubmission(operation.status)) note = next.reason;
        break;
      case "submit":
      case "refresh":
        break;
      default: {
        const exhaustive: never = next;
        return exhaustive;
      }
    }
  }
  if (operation.error !== null) {
    return { ...waiting, stage: "attention", note: operation.error.message, detail: note };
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
