import { PAYMENT_SUBSCRIPTION_PLAN_STATUSES } from "@sdp/types/payments";
import { z } from "zod";
import { paymentAmountSchema, paymentTokenSchema } from "@/routes/payments/schemas";

export const subscriptionPlanIdParamsSchema = z.object({
  planId: z.string().min(1),
});

export const paymentSubscriptionPlanStatusSchema = z.enum(PAYMENT_SUBSCRIPTION_PLAN_STATUSES);

/**
 * Where a direct plan pays (PRO-2493): an entry in the project's address book, either an active
 * counterparty's Solana account or one of the organization's wallets. SDP derives the address and
 * pulls only into it.
 */
export const subscriptionPlanDestinationSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("counterparty_account"),
      counterpartyId: z.string().min(1),
      counterpartyAccountId: z.string().min(1),
    })
    .strict(),
  z.object({ type: z.literal("wallet"), walletId: z.string().min(1) }).strict(),
]);

export type SubscriptionPlanDestinationInput = z.infer<typeof subscriptionPlanDestinationSchema>;

const metadataUriSchema = z
  .string()
  .url({ protocol: /^https?$/ })
  .max(128);

/**
 * A plan is always created as a `draft`; `POST /:planId/activate` creates it on chain. The schema
 * is strict, so a field a plan no longer takes (`status`, `planPda`, `programPlanId`,
 * `destinationAddress`) is refused rather than ignored.
 */
export const createSubscriptionPlanSchema = z
  .object({
    ownerWalletId: z.string().min(1),
    token: paymentTokenSchema,
    amount: paymentAmountSchema,
    periodHours: z
      .number()
      .int()
      .positive()
      .max(24 * 365),
    destination: subscriptionPlanDestinationSchema.optional(),
    pullerWalletId: z.string().min(1).optional(),
    metadataUri: metadataUriSchema.optional(),
  })
  .strict();

/**
 * A `draft` plan may change its destination, puller and metadata; any plan that is not archived
 * may be archived. Activation has its own route.
 */
export const updateSubscriptionPlanSchema = z
  .object({
    destination: subscriptionPlanDestinationSchema.nullable().optional(),
    pullerWalletId: z.string().min(1).nullable().optional(),
    metadataUri: metadataUriSchema.nullable().optional(),
    status: z.literal("archived").optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided",
  })
  .refine(
    (value) =>
      value.status === undefined ||
      (value.destination === undefined &&
        value.pullerWalletId === undefined &&
        value.metadataUri === undefined),
    { message: "Archiving a plan changes nothing else" }
  );

/** `POST /:planId/activate` takes no fields. */
export const activateSubscriptionPlanSchema = z.object({}).strict();

export const listSubscriptionPlansQuerySchema = z.object({
  status: paymentSubscriptionPlanStatusSchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
