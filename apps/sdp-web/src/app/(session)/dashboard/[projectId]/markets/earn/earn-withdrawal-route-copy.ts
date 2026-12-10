import {
  type EarnWithdrawalRouteId,
  earnWithdrawalRouteOf,
} from "@sdp/types/earn-withdrawal-routes";
import type { OperationOption } from "@sdp/types/operations";
import type { MessageKey } from "@/i18n/messages";
import type { useTranslations } from "@/i18n/provider";

/** Every route's name and one-line promise, so the dashboard never shows the API's English. */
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
  recover_expired_escrow: {
    title: "DashboardEarn.core.routes.recover_expired_escrow",
    note: "DashboardEarn.core.routeNotes.recover_expired_escrow",
  },
  release_current_redemption: {
    title: "DashboardEarn.core.routes.release_current_redemption",
    note: "DashboardEarn.core.routeNotes.release_current_redemption",
  },
} as const satisfies Record<EarnWithdrawalRouteId, { title: MessageKey; note: MessageKey }>;

type Translate = ReturnType<typeof useTranslations>;

/**
 * A route's name and promise; a route this build doesn't know keeps the API's own label.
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
  if (route === null)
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
