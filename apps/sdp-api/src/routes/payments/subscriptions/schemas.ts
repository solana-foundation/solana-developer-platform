import { PAYMENT_SUBSCRIPTION_STATUSES } from "@sdp/types/payments";
import { timestampInputSchema } from "@sdp/types/timestamps";
import { z } from "zod";
import { solanaAddressSchema } from "@/routes/payments/schemas";

export const subscriptionIdParamsSchema = z.object({
  subscriptionId: z.string().min(1),
});

export const paymentSubscriptionStatusSchema = z.enum(PAYMENT_SUBSCRIPTION_STATUSES);

export const createSubscriptionSchema = z
  .object({
    planId: z.string().min(1),
    counterpartyId: z.string().min(1),
    subscriberAddress: solanaAddressSchema("subscriberAddress"),
  })
  .strict();

/** Building a subscriber transaction takes no fields: SDP derives every account. */
export const buildSubscriptionTransactionSchema = z.object({}).strict();

export const preparedTransactionParamsSchema = z.object({
  subscriptionId: z.string().min(1),
  transactionId: z.string().min(1),
});

export const submitSubscriptionTransactionSchema = z
  .object({
    /** The built transaction, base64, signed by the subscriber and nobody else. */
    signedTransaction: z.string().min(1).max(1700),
  })
  .strict();

/** The merchant's cancel takes no fields. */
export const cancelSubscriptionSchema = z.object({}).strict();

/** Unpause takes no fields. */
export const unpauseSubscriptionSchema = z.object({}).strict();

export const listSubscriptionsQuerySchema = z.object({
  planId: z.string().min(1).optional(),
  counterpartyId: z.string().min(1).optional(),
  status: paymentSubscriptionStatusSchema.optional(),
  dueBefore: timestampInputSchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * Manual collect takes no fields: the plan fixes the amount, the collector and the destination.
 */
export const collectSubscriptionSchema = z.object({}).strict();
