import { isSdpProgressOperationStatus, type Operation } from "@sdp/types/operations";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import type { useTranslations } from "@/i18n/provider";
import { explorerTxUrl } from "@/lib/explorer";
import type { EarnSectionOutcome } from "./earn-transaction-section";

/**
 * A submitted deposit's or withdrawal's toast, in the design's words (`earn-section-outcome.ts`):
 * "Depositing 100 USDC" loading while SDP moves it, then "Deposit confirmed" with View
 * transaction once it lands, or how it ended otherwise.
 */

type Translate = ReturnType<typeof useTranslations>;

/** sonner's toast types the design draws, each with its own dot. */
export type EarnSubmissionToastKind = "loading" | "info" | "success" | "warning" | "error";

export interface EarnSubmissionToast {
  readonly kind: EarnSubmissionToastKind;
  readonly title: string;
  readonly note: string | undefined;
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
 * confirming, and not waiting on a person to approve or sign it elsewhere.
 *
 * @param operation - The submission's operation, as last observed.
 * @returns Whether its toast loads and the record's verb for it spins.
 */
export function isEarnSubmissionMoving(operation: Operation): boolean {
  const next = operation.nextAction?.type;
  return (
    isSdpProgressOperationStatus(operation.status) &&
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
 * The toast for a submission as it stands. It loads only while SDP's own pipeline moves the work
 * and its watch is live; waiting on a person (a custody approval, a wallet signature) or on the
 * provider, or once the watch has gone cold, it says the same in a toast that stays until it is
 * updated or dismissed, since a loading toast can be neither closed nor timed out. Once its reads
 * stop or fail, that toast says the status could not be refreshed, as the record does.
 *
 * @param operation - The submission's operation, as last observed.
 * @param outcome - Its outcome (`earnDepositOutcome`, `earnWithdrawOutcome`).
 * @param watch - How its watch reads it now.
 * @param t - Translations.
 * @returns The toast to show.
 */
export function earnSubmissionToast(
  operation: Operation,
  outcome: EarnSectionOutcome,
  watch: EarnSubmissionWatch,
  t: Translate
): EarnSubmissionToast {
  if (outcome.tone !== "pending") {
    const signature = outcome.tone === "landed" ? operation.result?.signature : undefined;
    return {
      kind: FINAL_KINDS[outcome.tone],
      title: outcome.title,
      note: outcome.note,
      action: signature
        ? {
            label: t("DashboardEarn.core.viewTransaction"),
            href: explorerTxUrl(signature, CLUSTER_BY_SDP_ENVIRONMENT[operation.environment]),
          }
        : undefined,
      final: true,
    };
  }
  const next = operation.nextAction;
  if (next?.type === "sign_in_provider") {
    return {
      kind: "info",
      title: outcome.title,
      note: next.instructions,
      action:
        next.handoffUrl && isHttpsUrl(next.handoffUrl)
          ? {
              label: t("DashboardEarn.core.openProvider", { provider: next.provider }),
              href: next.handoffUrl,
            }
          : undefined,
      final: false,
    };
  }
  if (next?.type === "sign_transaction") {
    return {
      kind: "info",
      title: outcome.title,
      note: t("DashboardEarn.core.walletSignature"),
      action: undefined,
      final: false,
    };
  }
  if (watch.readFailed) {
    return {
      kind: "warning",
      title: outcome.title,
      note: t("DashboardEarn.core.refreshFailed"),
      action: undefined,
      final: false,
    };
  }
  return {
    kind: watch.live && isEarnSubmissionMoving(operation) ? "loading" : "info",
    title: outcome.title,
    note: outcome.note,
    action: undefined,
    final: false,
  };
}
