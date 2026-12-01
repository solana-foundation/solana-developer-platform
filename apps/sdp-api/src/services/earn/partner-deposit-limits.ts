import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { isDecimalString } from "@sdp/solana/amount";
import { z } from "zod";

const threshold = z
  .string()
  .max(128)
  .refine((value) => isDecimalString(value) && /[1-9]/.test(value), {
    abort: true,
    message: "Threshold must be a positive decimal amount",
  });

const limitSchema = z
  .strictObject({
    mode: z.enum(["shadow", "enforce"]),
    windowSeconds: z.int().positive().max(2_147_483_647),
    hardLimit: threshold,
    softLimit: threshold.optional(),
  })
  .refine(
    ({ hardLimit, softLimit }) =>
      softLimit === undefined || compareDecimalAmounts(softLimit, hardLimit) <= 0,
    "Soft limit cannot exceed the hard limit"
  );

export type EarnPartnerDepositLimit = z.infer<typeof limitSchema>;

/**
 * Policies by API key ID and input mint. Entries require Product and Security
 * sign-off. An absent entry is off.
 */
const PARTNER_DEPOSIT_LIMITS: Readonly<
  Record<string, Readonly<Record<string, EarnPartnerDepositLimit>>>
> = {};

export function resolveEarnPartnerDepositLimit(
  apiKeyId: string,
  mint: string
): EarnPartnerDepositLimit | null {
  const byMint = Object.hasOwn(PARTNER_DEPOSIT_LIMITS, apiKeyId)
    ? PARTNER_DEPOSIT_LIMITS[apiKeyId]
    : undefined;
  return byMint !== undefined && Object.hasOwn(byMint, mint)
    ? limitSchema.parse(byMint[mint])
    : null;
}
