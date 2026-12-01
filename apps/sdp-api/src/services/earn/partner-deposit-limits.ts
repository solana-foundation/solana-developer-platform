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

const registrySchema = z.record(z.string().min(1), z.record(z.string().min(1), limitSchema));

// Policies by project ID and input mint. Entries require Product and Security
// sign-off. Parse once at startup so invalid configuration cannot admit traffic.
const PARTNER_DEPOSIT_LIMITS = registrySchema.parse({} satisfies z.input<typeof registrySchema>);

/** Read the configured project allowance, if any, for this input mint. */
export function resolveEarnPartnerDepositLimit(
  projectId: string,
  mint: string
): EarnPartnerDepositLimit | null {
  const byMint = Object.hasOwn(PARTNER_DEPOSIT_LIMITS, projectId)
    ? PARTNER_DEPOSIT_LIMITS[projectId]
    : undefined;
  const limit = byMint !== undefined && Object.hasOwn(byMint, mint) ? byMint[mint] : undefined;
  return limit ?? null;
}
