import { z } from "zod";

export const listAnchorageProposalsSchema = z.object({
  walletId: z.string().min(1).max(128),
  kind: z.literal("transfer"),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export const cancelAnchorageProposalParams = z.object({ proposalId: z.string().min(1).max(128) });
