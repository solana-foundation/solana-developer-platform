import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import { operationIntentSchema } from "@sdp/types/operations";
import { z } from "zod";

/** Strategy selection and a funding source prepare one deposit intent. */
export const prepareEarnDepositSchema = operationIntentSchema.options[0].omit({ kind: true });

/**
 * The position supplies the strategy and owner for every exit. A request may name an exit;
 * a recovery is never named up front.
 */
export const prepareEarnWithdrawalSchema = operationIntentSchema.options[1]
  .omit({ kind: true })
  .extend({
    route: z
      .enum(EARN_WITHDRAWAL_EXIT_ROUTE_IDS)
      .optional()
      .describe(
        "Optional. The exit to prepare instead of SDP's default, as a route id from terms.options. Leave it out and SDP prepares the best open route: instant before delayed. A route the strategy can't take right now returns 400, and one SDP can't read returns 503."
      ),
  });
