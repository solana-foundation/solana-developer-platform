import { z } from "zod";
import { transferProposalIntentSchema } from "@/services/custody/signing/admitted-transfer-proposer";

/** Versioned, nonsecret account binding; provider credentials are always read live. */
export const fireblocksProposalBindingSchema = transferProposalIntentSchema
  .extend({
    version: z.literal(1),
    provider: z.literal("fireblocks"),
  })
  .strict();
