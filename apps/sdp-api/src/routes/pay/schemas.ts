import { isDecimalString } from "@sdp/solana/amount";
import { z } from "zod";
import { solanaAddressSchema } from "@/routes/payments/schemas";

export const transactionRequestBodySchema = z.object({ account: solanaAddressSchema("account") });

/**
 * The transaction request's query: the Solana Pay link names, as `debit`, the total the payment
 * page showed, which the request refuses to change. A link without it (an older QR code) is not
 * checked.
 */
export const transactionRequestQuerySchema = z.object({
  debit: z.string().max(40).refine(isDecimalString, "debit must be a decimal amount").optional(),
});
