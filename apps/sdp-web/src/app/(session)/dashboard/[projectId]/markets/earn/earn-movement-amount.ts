import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
import {
  type EarnMovement,
  formatMovementTickerAmount,
  isEarnMovementInFlight,
  movementAmountSign,
  movementTokenAmount,
  requestPastWaiting,
} from "./earn-movement-status";
import { pendingExitQuote } from "./earn-pending-exit";
import {
  type EarnAmountContext,
  type EarnAmountDisplay,
  earnAmountNote,
  earnRowAmount,
} from "./earn-row-amount";

/** A withdrawal still on its way out: what it is set to pay, or what was asked where none says. */
function pendingPayoutAmount(
  operation: EarnMovement,
  context: EarnAmountContext
): EarnAmountDisplay {
  const { locale, t } = context;
  const quote = operation.terms.payout?.quotedOutput ?? pendingExitQuote(operation);
  if (!quote) {
    const amount = formatMovementTickerAmount(operation, locale, t);
    return {
      figure: t("DashboardEarn.activity.setWhenPaid"),
      note: t("DashboardEarn.activity.requested", { amount }),
    };
  }
  return earnRowAmount(quote.value, quote, context, {
    certainty: t("DashboardEarn.activity.estimate"),
  });
}

/**
 * A movement's amount as its row states it: in dollars where SDP can stand behind them. A USD
 * stablecoin counts at face value, by its mint, as every Earn total counts it. Any other token
 * keeps its own units: SDP records no price from the time of a movement, and today's would restate
 * what was paid. A withdrawal under way shows what it is set to pay as an estimate, or that the
 * amount is set when paid where the provider quotes none, and only what was requested once it no
 * longer waits to be paid. Only a proven debit or credit is signed.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @param context - The token the row's mark shows, the viewer's locale and the translator.
 * @returns The figure, the line under it and what only a screen reader hears.
 */
export function earnMovementAmount(
  operation: EarnMovement,
  context: EarnAmountContext
): EarnAmountDisplay {
  const { locale, t } = context;
  let certainty: string | undefined;
  if (operation.kind === "earn.withdraw" && isEarnMovementInFlight(operation)) {
    if (requestPastWaiting(operation) === undefined) return pendingPayoutAmount(operation, context);
    // The quote no longer stands. Only the original request is known.
    certainty = t("DashboardEarn.activity.requestedAmount");
  }
  const amount = movementTokenAmount(operation);
  if (amount && isWellKnownUsdStableMint(amount.mint)) {
    return earnRowAmount(amount.value, amount, context, {
      certainty,
      sign: movementAmountSign(operation),
    });
  }
  const figure = formatMovementTickerAmount(operation, locale, t);
  // A dash says nothing aloud.
  if (!amount && operation.status === "completed") {
    return { figure, spokenNote: t("DashboardEarn.outcome.amountUnknown") };
  }
  // Any token that is not a USD stablecoin, or no token amount at all: shares, or every holding.
  return {
    figure,
    note: earnAmountNote(amount && t("DashboardEarn.activity.noUsdPrice"), certainty),
  };
}
