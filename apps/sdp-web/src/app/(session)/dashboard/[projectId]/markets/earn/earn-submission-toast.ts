import {
  isAwaitingSubmission,
  isSdpProgressOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import type { useTranslations } from "@/i18n/provider";
import { formatDateTimeWithZone } from "@/lib/date-format";
import { explorerTxUrl } from "@/lib/explorer";
import type { EarnSectionOutcome } from "./earn-transaction-section";

/**
 * A submitted deposit's or withdrawal's toast, in the design's words (`earn-section-outcome.ts`):
 * "Depositing 100 USDC" loading while SDP moves it, then "Deposit confirmed" with View
 * transaction once it lands, or how it ended otherwise.
 */

type Translate = ReturnType<typeof useTranslations>;

type CustodyApproval = Extract<NonNullable<Operation["nextAction"]>, { type: "sign_in_provider" }>;

/** sonner's toast types the design draws, each with its own dot. */
export type EarnSubmissionToastKind = "loading" | "info" | "success" | "warning" | "error";

export interface EarnSubmissionToast {
  readonly kind: EarnSubmissionToastKind;
  readonly title: string;
  readonly note: string | undefined;
  /** A second line under the note: an approval's deadline, or the wait an error leaves running. */
  readonly detail: string | undefined;
  /** A link out: the transaction on the explorer, or the custody provider that holds the work. */
  readonly action: { readonly label: string; readonly href: string } | undefined;
  /** The work landed or ended: this toast is its last, on the toaster's own timer. */
  readonly final: boolean;
}

/** How a submission's watch reads it now. */
export interface EarnSubmissionWatch {
  /** Its own watch still reads it, rather than only project-change hints. */
  readonly live: boolean;
  /** Its reads stopped, as when the feed no longer lists it, or fail: it shows the last state read. */
  readonly readFailed: boolean;
  /** The browser's clock (`useClientNow`), null until read: it closes an approval reads may miss. */
  readonly now: number | null;
}

/** What the toast is worded and dated in: the viewer's messages, locale and time zone. */
export interface EarnSubmissionToastFormat {
  readonly t: Translate;
  readonly locale: string;
  readonly timeZone: string;
}

const FINAL_KINDS = {
  landed: "success",
  failed: "error",
  ended: "warning",
} as const satisfies Record<
  Exclude<EarnSectionOutcome["tone"], "pending">,
  EarnSubmissionToastKind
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

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Work that waits on a custody approval: the provider's instructions, the deadline in the
 * viewer's zone and its https handoff. As the review's prompt does (`CustodyApprovalPrompt`), it
 * offers nothing time-limited before the browser's clock reads, and once the deadline passes it
 * stops asking while SDP checks the original request.
 */
function custodyApprovalToast(
  approval: CustodyApproval,
  title: string,
  now: number | null,
  { t, locale, timeZone }: EarnSubmissionToastFormat
): EarnSubmissionToast {
  const waiting: EarnSubmissionToast = {
    kind: "info",
    title,
    note: undefined,
    detail: undefined,
    action: undefined,
    final: false,
  };
  const { expiresAt } = approval;
  if (expiresAt !== undefined) {
    if (now === null) return waiting;
    if (isStoredDeadlineReached(expiresAt, now)) {
      return { ...waiting, kind: "warning", note: t("DashboardCustody.approvalWindowClosed") };
    }
  }
  const deadline = formatDateTimeWithZone(locale, timeZone, expiresAt);
  return {
    ...waiting,
    note: approval.instructions,
    detail: deadline === null ? undefined : t("DashboardCustody.approveBy", { deadline }),
    action:
      approval.handoffUrl && isHttpsUrl(approval.handoffUrl)
        ? {
            label: t("DashboardEarn.core.openProvider", { provider: approval.provider }),
            href: approval.handoffUrl,
          }
        : undefined,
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
 * @param outcome - Its outcome (`earnDepositOutcome`, `earnWithdrawOutcome`).
 * @param watch - How its watch reads it now.
 * @param format - The viewer's messages, locale and time zone.
 * @returns The toast to show.
 */
export function earnSubmissionToast(
  operation: Operation,
  outcome: EarnSectionOutcome,
  watch: EarnSubmissionWatch,
  format: EarnSubmissionToastFormat
): EarnSubmissionToast {
  const { t } = format;
  if (outcome.tone !== "pending") {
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
      final: true,
    };
  }
  const waiting = { title: outcome.title, detail: undefined, action: undefined, final: false };
  const next = operation.nextAction;
  let note = outcome.note;
  if (next !== null) {
    switch (next.type) {
      case "sign_in_provider":
        return custodyApprovalToast(next, outcome.title, watch.now, format);
      case "sign_transaction":
        return { ...waiting, kind: "info", note: t("DashboardEarn.core.walletSignature") };
      case "wait":
        // A payout or deposit note would imply that dispatch already succeeded.
        if (operation.error !== null || isAwaitingSubmission(operation.status)) note = next.reason;
        break;
      case "submit":
      case "refresh":
      case "select_option":
        break;
      default: {
        const exhaustive: never = next;
        return exhaustive;
      }
    }
  }
  if (operation.error !== null) {
    return { ...waiting, kind: "warning", note: operation.error.message, detail: note };
  }
  if (watch.readFailed) {
    return { ...waiting, kind: "warning", note: t("DashboardEarn.core.refreshFailed") };
  }
  return {
    ...waiting,
    kind: watch.live && isEarnSubmissionMoving(operation) ? "loading" : "info",
    note,
  };
}
