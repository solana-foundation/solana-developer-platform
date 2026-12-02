import {
  EARN_WITHDRAWAL_EXIT_ROUTE_IDS,
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteUnavailableSchema,
} from "@sdp/types/earn-withdrawal-routes";
import { EarnApiError } from "@/lib/earn-client";

/**
 * The exits a refused preparation says are still open. The API names them when the route it
 * tried can't pay right now (a vault short of instant liquidity), and never switches by itself.
 *
 * @param cause - What preparing the withdrawal threw.
 * @return The open exits this dashboard can name, in SDP's order, or `undefined` for none.
 */
export function routesStillOpen(cause: unknown): EarnWithdrawalExitRouteId[] | undefined {
  if (!(cause instanceof EarnApiError)) return undefined;
  const refusal = earnWithdrawalRouteUnavailableSchema.safeParse(cause.details);
  if (!refusal.success) return undefined;
  const open = EARN_WITHDRAWAL_EXIT_ROUTE_IDS.filter((id) => refusal.data.routes.includes(id));
  return open.length === 0 ? undefined : open;
}
