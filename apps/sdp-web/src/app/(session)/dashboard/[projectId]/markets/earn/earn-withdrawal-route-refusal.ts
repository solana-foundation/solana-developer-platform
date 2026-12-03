import {
  type EarnWithdrawalExitRouteId,
  earnWithdrawalRouteUnavailableSchema,
} from "@sdp/types/earn-withdrawal-routes";
import { EarnApiError } from "@/lib/earn-client";

/**
 * The exits a refused preparation says are still open. The API names them when the route it
 * tried can't pay right now (a vault short of instant liquidity), and never switches by itself.
 *
 * @param cause - What preparing the withdrawal threw.
 * @return The open exits, in SDP's order, or `undefined` for none or a route this build lacks.
 */
export function routesStillOpen(cause: unknown): EarnWithdrawalExitRouteId[] | undefined {
  if (!(cause instanceof EarnApiError)) return undefined;
  const refusal = earnWithdrawalRouteUnavailableSchema.safeParse(cause.details);
  return refusal.success && refusal.data.routes.length > 0 ? refusal.data.routes : undefined;
}
