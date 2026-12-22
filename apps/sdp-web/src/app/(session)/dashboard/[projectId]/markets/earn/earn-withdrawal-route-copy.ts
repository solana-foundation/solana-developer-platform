import {
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteOf,
} from "@sdp/types/earn-withdrawal-routes";
import {
  type Operation,
  type OperationOption,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import type { MessageKey } from "@/i18n/messages";
import type { useTranslations } from "@/i18n/provider";

/** Every exit's name and one-line promise, so the dashboard never shows the API's English. */
export const EARN_WITHDRAWAL_ROUTE_COPY = {
  direct: {
    title: "DashboardEarn.core.routes.direct",
    note: "DashboardEarn.core.routeNotes.direct",
  },
  provider_order: {
    title: "DashboardEarn.core.routes.provider_order",
    note: "DashboardEarn.core.routeNotes.provider_order",
  },
  operator_redemption: {
    title: "DashboardEarn.core.routes.operator_redemption",
    note: "DashboardEarn.core.routeNotes.operator_redemption",
  },
  solver_queue: {
    title: "DashboardEarn.core.routes.solver_queue",
    note: "DashboardEarn.core.routeNotes.solver_queue",
  },
} as const satisfies Record<EarnWithdrawalExitRouteId, { title: MessageKey; note: MessageKey }>;

type Translate = ReturnType<typeof useTranslations>;

/**
 * An exit's name and promise; one this build doesn't know keeps the API's own label.
 *
 * @param option - The route as the operation offers it.
 * @param t - The translator.
 * @returns The route's title and one-line promise.
 */
export function earnWithdrawalRouteCopy(
  option: OperationOption,
  t: Translate
): { title: string; note: string } {
  const route = earnWithdrawalRouteOf(option);
  if (route?.purpose !== "exit")
    return {
      title: option.label,
      note: t(
        option.settlement === "instant"
          ? "DashboardEarn.core.routeNotes.instant"
          : "DashboardEarn.core.routeNotes.delayed"
      ),
    };
  const copy = EARN_WITHDRAWAL_ROUTE_COPY[route.id];
  return { title: t(copy.title), note: t(copy.note) };
}

/**
 * Whether cancelling leaves the redemption's token in the wallet, where a queued request gets its
 * shares back. Reads the same from the withdrawal and from the operation that cancels it.
 *
 * @param operation - The withdrawal, or the operation that cancels it.
 * @returns Whether a redemption's own token comes back rather than the shares.
 */
export function cancelsRedemption(operation: Operation): boolean {
  const option = preparedWithdrawalOption(operation);
  const route = option === null ? undefined : earnWithdrawalRouteOf(option)?.id;
  return route === "operator_redemption" || route === "release_current_redemption";
}

/**
 * What cancelling a pending withdrawal does with the money, before it is sent.
 *
 * @param operation - The withdrawal, or the operation that cancels it.
 * @param t - The translator.
 * @returns The sentence.
 */
export function earnCancelNote(operation: Operation, t: Translate): string {
  return t(
    cancelsRedemption(operation)
      ? "DashboardEarn.core.cancelNotes.operator_redemption"
      : "DashboardEarn.core.cancelNotes.solver_queue"
  );
}

/**
 * What a cancelled withdrawal left behind, where the operation states no amount.
 *
 * @param operation - The withdrawal, or the operation that cancelled it.
 * @param t - The translator.
 * @returns The sentence.
 */
export function earnCancelledNote(operation: Operation, t: Translate): string {
  return t(
    cancelsRedemption(operation)
      ? "DashboardEarn.outcome.releasedNote"
      : "DashboardEarn.outcome.sharesReturned"
  );
}
