import { isDecimalString } from "@sdp/solana/amount";
import { z } from "zod";
import { solanaAddressSchema } from "@/routes/payments/schemas";

export const transactionRequestBodySchema = z.object({ account: solanaAddressSchema("account") });

/**
 * The longest total the API emits: formatted from u64 base units at up to 255 decimals (a mint's
 * u8 precision), so at most `0.` and 255 digits, or 20 integer digits and a point.
 */
const MAX_DEBIT_LENGTH = 2 + 255;

/**
 * The transaction request's query: the Solana Pay link names, as `debit`, the total the payment
 * page showed, which the request refuses to change. A link without it (an older QR code) is not
 * checked.
 */
export const transactionRequestQuerySchema = z.object({
  debit: z
    .string()
    .max(MAX_DEBIT_LENGTH)
    .refine(isDecimalString, "debit must be a decimal amount")
    .optional(),
});
