import { PAYMENT_REQUEST_STATUSES } from "@sdp/types/payments";
import { solanaClusterSchema } from "@sdp/types/solana-cluster-schema";
import { z } from "zod";

/**
 * The API's public read of a payment link (`GET /pay/:token`), parsed where it arrives: the page
 * draws it on the web server, and the status watch reads it again from the payer's browser.
 */
export const payLinkSchema = z.object({
  amount: z.string(),
  /** The token's own transfer fee, sent on top of `amount`; absent from an older API. */
  transferFee: z.string().nullable().default(null),
  /** What the payer's transfer totals, `amount` plus `transferFee`; null on a closed link. */
  payerAmount: z.string().nullable().optional(),
  tokenSymbol: z.string(),
  recipient: z.string(),
  status: z.enum(PAYMENT_REQUEST_STATUSES),
  expiresAt: z.string().nullable(),
  network: solanaClusterSchema,
  solanaPayUrl: z.string().nullable(),
});
