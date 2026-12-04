import { z } from "zod";
import type { CustodyProposalRow } from "@/db/repositories/custody-proposals.repository";
import { transferProposalIntentSchema } from "@/services/custody/signing/admitted-transfer-proposer";

/** Versioned, nonsecret account binding; provider credentials are always read live. */
export const fireblocksProposalBindingSchema = transferProposalIntentSchema
  .extend({
    version: z.literal(1),
    provider: z.literal("fireblocks"),
  })
  .strict();

/** The provider status the transfer response reads from the payment row. */
export function fireblocksStatusProjection(proposal: CustodyProposalRow) {
  if (proposal.provider !== "fireblocks") return {};
  const { providerStatus, providerSubStatus } = proposal.state;
  return providerStatus === null
    ? { fireblocksSubStatus: providerSubStatus }
    : { fireblocksStatus: providerStatus, fireblocksSubStatus: providerSubStatus };
}
