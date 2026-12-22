import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { formatReviewTokenQuantity, formatUsd, tokenSymbol } from "./earn-format";
import {
  depositInputAmount,
  type EarnMovement,
  formatMovementTickerAmount,
  isEarnMovementInFlight,
  movementAmountSign,
  movementRecoveryRoute,
  movementSettlement,
  movementTokenAmount,
} from "./earn-movement-status";
import { providerRequestState } from "./earn-withdrawal-recovery";
import { isWellKnownUsdStableMint } from "./holdings/holdings-allocation";

/** A movement's amount as Activity states it (`earnMovementAmount`). */
export interface EarnMovementAmount {
  /** Dollars for a USD stablecoin, else the amount in its own units. */
  figure: string;
  /** Under the figure, a line each: how sure it is, the token it is in, why it has no dollars. */
  note?: string;
  /** The note only spells out USDC, which the row's token mark shows but never says aloud. */
  noteHidden?: boolean;
}

/** A withdrawal still on its way out. A recovery pays nothing, so it never is one. */
function isPayoutPending(operation: EarnMovement): boolean {
  return (
    operation.kind === "earn.withdraw" &&
    isEarnMovementInFlight(operation) &&
    movementRecoveryRoute(operation) === undefined
  );
}

/**
 * The token amount a row states: the proven delivery of a completed movement, else what it asked
 * to move, a cancelled one's included. Shares, everything and an unproven delivery state none.
 */
function statedTokenAmount(operation: EarnMovement): { mint: string; value: string } | undefined {
  const { intent, status } = operation;
  if (status === "completed") return movementTokenAmount(operation);
  if (intent.kind === "earn.deposit") return depositInputAmount(operation);
  if (movementRecoveryRoute(operation) || movementSettlement(operation) === "returned") {
    return undefined;
  }
  return "mint" in intent.amount ? intent.amount : undefined;
}

/** A withdrawal still on its way out: what its route quoted, or what was asked where none did. */
function pendingPayoutAmount(
  operation: EarnMovement,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): EarnMovementAmount {
  const quote = operation.terms.payout?.quotedOutput ?? operation.terms.estimate;
  if (!quote) {
    const amount = formatMovementTickerAmount(operation, locale, t);
    return {
      figure: t("DashboardEarn.activity.setWhenPaid"),
      note: t("DashboardEarn.activity.requested", { amount }),
    };
  }
  const estimate = t("DashboardEarn.activity.estimate");
  if (isWellKnownUsdStableMint(quote.mint)) {
    return { figure: formatUsd(quote.value, locale), note: estimate };
  }
  return {
    figure: formatReviewTokenQuantity(quote, locale),
    note: `${estimate}\n${t("DashboardEarn.activity.noUsdPrice")}`,
  };
}

/**
 * What a withdrawal asked for, once its provider request stops waiting to be paid: its shares are
 * coming back or SDP is checking how it closed, so what its route quoted no longer stands.
 */
function requestedWithdrawalAmount(
  operation: EarnMovement,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): EarnMovementAmount {
  const requested = t("DashboardEarn.activity.requestedAmount");
  const amount = statedTokenAmount(operation);
  if (amount && isWellKnownUsdStableMint(amount.mint)) {
    return { figure: formatUsd(amount.value, locale), note: requested };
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
 * what was paid. A withdrawal under way shows what its route quoted as an estimate, or that the
 * amount is set when paid where the provider quotes none, and only what was requested once its
 * provider request stops waiting to be paid. Only a proven debit or credit is signed.
 *
 * @param operation - The movement (`isEarnMovement`).
 * @param locale - The viewer's locale.
 * @param t - The translator.
 * @returns The figure and the line under it.
 */
export function earnMovementAmount(
  operation: EarnMovement,
  locale: string,
  t: (key: MessageKey, values?: TranslationValues) => string
): EarnMovementAmount {
  if (isPayoutPending(operation)) {
    return (providerRequestState(operation) ?? "waiting") === "waiting"
      ? pendingPayoutAmount(operation, locale, t)
      : requestedWithdrawalAmount(operation, locale, t);
  }
  const ticker = formatMovementTickerAmount(operation, locale, t);
  const amount = statedTokenAmount(operation);
  if (!amount) return { figure: ticker };
  if (!isWellKnownUsdStableMint(amount.mint)) {
    return { figure: ticker, note: t("DashboardEarn.activity.noUsdPrice") };
  }
  return {
    figure: `${movementAmountSign(operation)}${formatUsd(amount.value, locale)}`,
    note: formatReviewTokenQuantity(amount, locale),
    noteHidden: tokenSymbol(amount.mint) === "USDC",
  };
}
