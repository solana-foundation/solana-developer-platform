import { customerReferenceSchema } from "@sdp/types/earn-core";
import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import { operationIntentSchema } from "@sdp/types/operations";
import { isAddress } from "@solana/addresses";
import { z } from "zod";

/** Strategy selection and a funding source prepare one deposit intent. */
export const prepareEarnDepositSchema = operationIntentSchema.options[0]
  .omit({ kind: true })
  .extend({
    externalId: customerReferenceSchema
      .optional()
      .describe(
        "Optional customer reference for an ownerAddress, such as customer_12345. Use an opaque ID without personal information. The first reference binds this wallet in this project and environment. Omit it or repeat it on later deposits."
      ),
  });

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
        "Choose a route from `terms.options`. By default, SDP tries instant routes before delayed ones. A closed route returns 400. If SDP can't check the route, it returns 503."
      ),
  });

export const updateCustomerReferenceSchema = z.strictObject({
  ownerAddress: z
    .string()
    .max(44)
    .refine((address): boolean => isAddress(address)),
  reference: customerReferenceSchema,
});
