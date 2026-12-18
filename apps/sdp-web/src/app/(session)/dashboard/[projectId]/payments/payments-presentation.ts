import type {
  PaymentTransferBatch,
  PaymentTransferRecipient,
  PaymentTransferStatus,
  PaymentTransferSummary,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { StatusTone } from "@sdp/ui/status-text";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatListTokenAmount, formatReviewTokenAmount } from "@/lib/token-amount-format";

/** Whether a transfer brought value into the wallet: a buy, or anything inbound. */
export function isInboundTransfer(transfer: PaymentTransferSummary): boolean {
  return transfer.type === "onramp" || transfer.direction === "inbound";
}

/**
 * How each transfer status reads in a Payments list. Finer than the shared success / pending /
 * danger / neutral tone: a transfer the rails are moving ("processing", "settling") is
 * progress, while one waiting on a person or a payer ("pending", "awaiting payment") needs
 * attention.
 */
export const PAYMENT_STATUS_TONE = {
  pending: "attention",
  processing: "progress",
  confirmed: "positive",
  finalized: "positive",
  failed: "critical",
  awaiting_payment: "attention",
  settling: "progress",
  completed: "positive",
  canceled: "neutral",
  expired: "neutral",
} as const satisfies Record<PaymentTransferStatus, StatusTone>;

export type ActivityKind = "pay" | "deposit" | "transfer" | "batch";

/**
 * The one word a Payments activity row leads with. Kinds the ledger names win; older rows
 * without a kind fall back to their type and direction.
 *
 * @param transfer - The transfer summary.
 * @returns What kind of movement the row is.
 */
export function activityKind(
  transfer: Pick<PaymentTransferSummary, "kind" | "type" | "direction">
): ActivityKind {
  switch (transfer.kind) {
    case "batch_pay":
      return "batch";
    case "pay":
    case "confidential_pay":
    case "recurring_pay":
    case "offramp":
      return "pay";
    case "deposit":
    case "request_deposit":
    case "onramp":
      return "deposit";
    default:
      break;
  }
  if (transfer.type === "transfer_batch") return "batch";
  if (transfer.type === "onramp") return "deposit";
  if (transfer.type === "offramp") return "pay";
  return transfer.direction === "inbound" ? "deposit" : "transfer";
}

export const ACTIVITY_KIND_MESSAGE_KEYS = {
  pay: "DashboardPayments.activityKind.pay",
  deposit: "DashboardPayments.activityKind.deposit",
  transfer: "DashboardPayments.activityKind.transfer",
  batch: "DashboardPayments.activityKind.batch",
} as const satisfies Record<ActivityKind, MessageKey>;

const DECIMAL_AMOUNT = /^-?\d+(\.\d+)?$/;

/**
 * A decimal amount by the dashboard's rule (`formatListTokenAmount`): grouping, two places, cut
 * not rounded, "<0.01" for dust. A point with no digit before or after it (".5", "5.") is written
 * too. Non-numeric input passes through.
 *
 * @param value - Decimal string.
 * @param locale - Formatting locale.
 * @returns The formatted amount.
 */
export function formatDecimalAmount(value: string, locale?: string): string {
  const decimal = spellDecimal(value);
  if (!DECIMAL_AMOUNT.test(decimal)) return formatNumericFallback(decimal, value, locale);
  return formatListTokenAmount(decimal, locale);
}

/**
 * A decimal amount on a review screen, by the dashboard's review rule (`formatReviewTokenAmount`):
 * up to six significant digits, at least two places, cut not rounded. Non-numeric input passes
 * through.
 *
 * @param value - Decimal string.
 * @param locale - Formatting locale.
 * @returns The formatted amount.
 */
export function formatReviewDecimalAmount(value: string, locale?: string): string {
  const decimal = spellDecimal(value);
  if (!DECIMAL_AMOUNT.test(decimal)) return formatNumericFallback(decimal, value, locale);
  return formatReviewTokenAmount(decimal, locale);
}

/**
 * Every digit a decimal amount has, with grouping and at least two places: for a network fee,
 * which sits far below the hundredth `formatDecimalAmount` shows.
 *
 * @param value - Decimal string.
 * @param locale - Formatting locale.
 * @returns The formatted amount.
 */
export function formatExactDecimalAmount(value: string, locale?: string): string {
  const decimal = spellDecimal(value);
  if (!DECIMAL_AMOUNT.test(decimal)) return formatNumericFallback(decimal, value, locale);
  const fractionDigits = decimal.split(".")[1]?.length ?? 0;
  // SAFETY: DECIMAL_AMOUNT matched, so `decimal` is a decimal literal Intl formats exactly.
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.min(Math.max(2, fractionDigits), 100),
  }).format(decimal as `${number}`);
}

/** ".000001" and "5." as typed, spelled "0.000001" and "5" so they take the exact path. */
function spellDecimal(value: string): string {
  return value
    .trim()
    .replace(/^(-?)\.(?=\d)/, "$10.")
    .replace(/(\d)\.$/, "$1");
}

function formatNumericFallback(decimal: string, value: string, locale?: string): string {
  const numeric = Number(decimal);
  return decimal !== "" && Number.isFinite(numeric)
    ? new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
        numeric
      )
    : value;
}

/**
 * A ramp's fiat side: the provider's reported payout once a sale pays, else
 * the quote, and null while neither is known.
 */
export function rampFiatSide(
  transfer: PaymentTransferSummary
): { amount: string; currency: string } | null {
  const quoted =
    transfer.fiatAmount && transfer.fiatCurrency
      ? { amount: transfer.fiatAmount, currency: transfer.fiatCurrency }
      : null;
  return transfer.fiatPayout ?? quoted;
}

/** What a sale paid out, for display (see `rampFiatSide`). */
export function saleFiatLabel(transfer: PaymentTransferSummary, locale?: string): string | null {
  const sold = rampFiatSide(transfer);
  return sold ? `${formatDecimalAmount(sold.amount, locale)} ${sold.currency.toUpperCase()}` : null;
}

/**
 * An amount with the sign of its direction and its asset: "+18.40 SOL", "−2,400.00 USDC".
 * A token amount reads at two places, as every list writes one (`formatListTokenAmount`); a fiat
 * amount keeps every digit it has (`formatExactDecimalAmount`), since a currency such as KWD
 * has three. Uses the typographic minus so signed columns align.
 *
 * @param amount - Unsigned or signed decimal string.
 * @param direction - "inbound" signs +, "outbound" signs −, anything else is unsigned.
 * @param asset - Asset label appended after a space, when known.
 * @param kind - Whether the amount is in a token or a fiat currency.
 * @param locale - Formatting locale.
 * @returns The signed amount, or null without an amount.
 */
export function formatSignedAmount(
  amount: string | undefined,
  direction: "inbound" | "outbound" | undefined,
  asset: string | undefined,
  kind: "token" | "fiat",
  locale?: string
): string | null {
  if (!amount) return null;
  const magnitude = amount.replace(/^[-+]/, "");
  const unsigned =
    kind === "token"
      ? formatListTokenAmount(magnitude, locale)
      : formatExactDecimalAmount(magnitude, locale);
  const sign = direction === "inbound" ? "+" : direction === "outbound" ? "−" : "";
  return `${sign}${unsigned}${asset ? ` ${asset}` : ""}`;
}

const ELAPSED_UNITS = [
  { unit: "minute", ms: 60_000 },
  { unit: "hour", ms: 3_600_000 },
  { unit: "day", ms: 86_400_000 },
] as const;

/**
 * How long ago, in one narrow unit: "2m", "3h", "5d" (locale-aware). Under a minute reads
 * as "1m"; a week or more, and anything in the future, reads as a short date.
 *
 * @param iso - ISO timestamp.
 * @param locale - Formatting locale.
 * @param timeZone - The viewer's zone (`useTimeZone` or `getRequestTimeZone`), for the date.
 * @param now - Reference time, for tests.
 * @returns The elapsed label, or null for a missing or invalid timestamp.
 */
export function formatElapsedShort(
  iso: string | undefined,
  locale: string,
  timeZone: string,
  now: number = Date.now()
): string | null {
  if (!iso) return null;
  const time = parseStoredTimestamp(iso);
  if (Number.isNaN(time)) return null;
  const elapsed = now - time;
  if (elapsed < 0 || elapsed >= 7 * 86_400_000) {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone }).format(
      time
    );
  }
  const { unit, ms } =
    [...ELAPSED_UNITS].reverse().find((candidate) => elapsed >= candidate.ms) ?? ELAPSED_UNITS[0];
  const value = Math.max(1, Math.floor(elapsed / ms));
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
    value
  );
}

export interface BatchSummary {
  key: MessageKey;
  values: TranslationValues;
  tone: StatusTone;
}

/**
 * What a batch row says about its payments. With recipients it counts them ("1 of 8 failed",
 * "18 of 40 confirmed"); without, it reads the batch's own status, which cannot say how many.
 *
 * @param batch - The batch.
 * @param recipients - The batch's recipients, when they were fetched.
 * @returns The message, its values and its tone.
 */
export function summarizeBatch(
  batch: Pick<PaymentTransferBatch, "status" | "recipientCount">,
  recipients?: readonly Pick<PaymentTransferRecipient, "status">[]
): BatchSummary {
  const count = recipients?.length ?? batch.recipientCount;
  if (batch.status === "archived") {
    return { key: "DashboardPayments.batchSummary.archived", values: { count }, tone: "neutral" };
  }
  if (recipients && recipients.length > 0) {
    const failed = recipients.filter((recipient) => recipient.status === "failed").length;
    const confirmed = recipients.filter((recipient) => recipient.status === "confirmed").length;
    if (failed === count) {
      return {
        key: "DashboardPayments.batchSummary.allFailed",
        values: { count },
        tone: "critical",
      };
    }
    if (failed > 0) {
      return {
        key: "DashboardPayments.batchSummary.someFailed",
        values: { failed, count },
        tone: "attention",
      };
    }
    if (confirmed === count) {
      return {
        key: "DashboardPayments.batchSummary.allSettled",
        values: { count },
        tone: "positive",
      };
    }
    return {
      key: "DashboardPayments.batchSummary.confirmedOf",
      values: { confirmed, count },
      tone: "progress",
    };
  }
  switch (batch.status) {
    case "confirmed":
      return {
        key: "DashboardPayments.batchSummary.allSettled",
        values: { count },
        tone: "positive",
      };
    case "failed":
      return {
        key: "DashboardPayments.batchSummary.allFailed",
        values: { count },
        tone: "critical",
      };
    case "partially_failed":
      return {
        key: "DashboardPayments.batchSummary.partiallyFailed",
        values: { count },
        tone: "attention",
      };
    case "processing":
      return { key: "DashboardPayments.batchSummary.sending", values: { count }, tone: "progress" };
    default:
      return {
        key: "DashboardPayments.batchSummary.pending",
        values: { count },
        tone: "attention",
      };
  }
}
