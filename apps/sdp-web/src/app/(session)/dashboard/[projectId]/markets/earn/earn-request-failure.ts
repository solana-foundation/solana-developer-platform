import type { MessageKey } from "@/i18n/messages";
import type { useTranslations } from "@/i18n/provider";
import { EarnApiError } from "@/lib/earn-client";

/** What a section or the review dialog asked SDP for. */
type EarnRequest = "prepare" | "submit" | "cancel" | "refresh";

/** A request the page never sent, with the message that says why. */
export class EarnRequestNotSentError extends Error {
  override name = "EarnRequestNotSentError";
  constructor(readonly messageKey: MessageKey) {
    super(messageKey);
  }
}

/**
 * Whether the answer is SDP refusing, which it words for people. A 5xx without a code is the
 * dashboard's proxy repeating a network error. A submission's 5xx, and any key still in flight,
 * can follow work SDP has already sent.
 */
function isRefusal({ code, status }: EarnApiError, asked: EarnRequest): boolean {
  if (code === "IDEMPOTENCY_KEY_IN_FLIGHT") return false;
  return status < 500 || (code !== undefined && asked !== "submit");
}

/**
 * Why a request failed, for whoever pressed. A refusal reads as SDP wrote it. An answer that never
 * came, or that the page can't read, says nothing of what SDP did, and only a submission moves
 * money: it says that pressing again is safe, since that sends the same request under the key it
 * keeps (`sendOperationAction`), and SDP answers it with the work it already took.
 *
 * @param cause - What the request threw.
 * @param asked - What it asked for.
 * @param t - Translator.
 * @returns The sentence to show.
 */
export function earnRequestFailure(
  cause: unknown,
  asked: EarnRequest,
  t: ReturnType<typeof useTranslations>
): string {
  if (cause instanceof EarnRequestNotSentError) return t(cause.messageKey);
  if (cause instanceof EarnApiError && isRefusal(cause, asked)) return cause.message;
  return asked === "submit"
    ? t("DashboardEarn.core.submitUnconfirmed")
    : t("DashboardEarn.core.actionFailed");
}
