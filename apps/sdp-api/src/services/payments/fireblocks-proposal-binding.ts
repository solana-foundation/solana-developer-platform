import { z } from "zod";
import { transferProposalIntentSchema } from "@/services/custody/signing/admitted-transfer-proposer";

/** Versioned, nonsecret account binding; provider credentials are always read live. */
export const fireblocksProposalBindingSchema = transferProposalIntentSchema
  .extend({
    version: z.literal(1),
    provider: z.literal("fireblocks"),
  })
  .strict();

export const transferBindingSchema = z.discriminatedUnion("provider", [
  fireblocksProposalBindingSchema,
  fireblocksProposalBindingSchema.extend({
    provider: z.literal("privy"),
    vaultAccountId: z.string().regex(/^privy_[a-zA-Z0-9_-]+$/),
  }),
]);
