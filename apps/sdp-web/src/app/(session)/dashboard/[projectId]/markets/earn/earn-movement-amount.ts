import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatReviewTokenQuantity, formatUsd, tokenSymbol } from "./earn-format";
import {
  type EarnMovement,
  formatMovementTickerAmount,
  isEarnMovementInFlight,
  movementAmountSign,
  movementTokenAmount,
  requestPastWaiting,
} from "./earn-movement-status";
import { pendingExitQuote } from "./earn-pending-exit";
import { isWellKnownUsdStableMint } from "./holdings/holdings-allocation";

/** A movement's amount as Activity states it (`earnMovementAmount`). */
export interface EarnMovementAmount {
  /** Dollars for a USD stablecoin, else the amount in its own units. */
  figure: string;
  /** Under the figure, a line each: how sure it is, the token it is in, why it has no dollars. */
  note?: string;
  /** For a screen reader alone: USDC's amount, whose mark the row shows, or what a dash stands for. */
  spokenNote?: string;
}

/** What a row brings to the amount it states. */
interface EarnMovementAmountContext {
  /** The token the row's mark shows, undefined where it draws none. */
  markMint: string | undefined;
  locale: string;
  t: (key: MessageKey, values?: TranslationValues) => string;
}

/**
 * A USD stablecoin's amount in dollars, over its token amount. The design draws no line for USDC,
 * which the row's mark shows and never says aloud, so there only a screen reader gets it. Until a
 * payout swap pays, its mark shows the token it leaves, so the line naming the one it pays stays.
 */
function dollarAmount(
  amount: { mint: string; value: string },
  { locale, markMint }: Pick<EarnMovementAmountContext, "locale" | "markMint">,
  { certainty, sign = "" }: { certainty?: string; sign?: string }
): EarnMovementAmount {
  const figure = `${sign}${formatUsd(amount.value, locale)}`;
  const tokens = formatReviewTokenQuantity(amount, locale);
  if (amount.mint === markMint && tokenSymbol(amount.mint) === "USDC") {
    return { figure, note: certainty, spokenNote: tokens };
  }
  return { figure, note: certainty === undefined ? tokens : `${certainty}\n${tokens}` };
}

/** A withdrawal still on its way out: what it is set to pay, or what was asked where none says. */
function pendingPayoutAmount(
  operation: EarnMovement,
  context: EarnMovementAmountContext
): EarnMovementAmount {
  const { locale, t } = context;
  const quote = operation.terms.payout?.quotedOutput ?? pendingExitQuote(operation);
  if (!quote) {
    const amount = formatMovementTickerAmount(operation, locale, t);
    return {
      figure: t("DashboardEarn.activity.setWhenPaid"),
      note: t("DashboardEarn.activity.requested", { amount }),
    };
  }
  const estimate = t("DashboardEarn.activity.estimate");
  if (isWellKnownUsdStableMint(quote.mint)) {
    return dollarAmount(quote, context, { certainty: estimate });
  }
  return {
    figure: formatReviewTokenQuantity(quote, locale),
    note: `${estimate}\n${t("DashboardEarn.activity.noUsdPrice")}`,
  };
}

/**
 * What a withdrawal asked for, once it no longer waits to be paid: it expired, it is being
 * cancelled or SDP is checking how its request closed, so what it was set to pay no longer stands.
 */
function requestedWithdrawalAmount(
  operation: EarnMovement,
  context: EarnMovementAmountContext
): EarnMovementAmount {
  const { locale, t } = context;
  const requested = t("DashboardEarn.activity.requestedAmount");
  const amount = movementTokenAmount(operation);
  if (amount && isWellKnownUsdStableMint(amount.mint)) {
    return dollarAmount(amount, context, { certainty: requested });
  }
  return {
    figure: formatMovementTickerAmount(operation, locale, t),
    note: amount ? `${requested}\n${t("DashboardEarn.activity.noUsdPrice")}` : requested,
  };
}

/**
 * A movement's amount as Activity states it: in dollars where SDP can stand behind them. A USD
 * stablecoin counts at face value, by its mint, as every Earn total counts it. Any other token
 * keeps its own units: SDP records no price from the time of a movement, and today's would restate
 * what was paid. A withdrawal under way shows what it is set to pay as an estimate, or that the
 * amount is set when paid where the provider quotes none, and only what was requested once it no
 * longer waits to be paid. Only a proven debit or credit is signed.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @param context - The token the row's mark shows, the viewer's locale and the translator.
 * @returns The figure and the lines under it.
 */
export function earnMovementAmount(
  operation: EarnMovement,
  context: EarnMovementAmountContext
): EarnMovementAmount {
  if (operation.kind === "earn.withdraw" && isEarnMovementInFlight(operation)) {
    return requestPastWaiting(operation) === undefined
      ? pendingPayoutAmount(operation, context)
      : requestedWithdrawalAmount(operation, context);
  }
  const { locale, t } = context;
  const ticker = formatMovementTickerAmount(operation, locale, t);
  const amount = movementTokenAmount(operation);
  if (!amount) {
    // A dash says nothing aloud.
    const unproven = operation.status === "completed";
    return {
      figure: ticker,
      spokenNote: unproven ? t("DashboardEarn.outcome.amountUnknown") : undefined,
    };
  }
  if (!isWellKnownUsdStableMint(amount.mint)) {
    return { figure: ticker, note: t("DashboardEarn.activity.noUsdPrice") };
  }
  return dollarAmount(amount, context, { sign: movementAmountSign(operation) });
}
