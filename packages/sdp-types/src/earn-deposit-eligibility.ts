import { z } from "zod";

/** Internal dashboard check: custody wallets only, resolved within the caller's project. */
export const earnDepositEligibilityQuerySchema = z.strictObject({
  strategyId: z.string().min(1).max(128),
  walletId: z.string().min(1).max(128),
});

/** Approval is advisory at read time; money-in always checks again. */
export const earnDepositEligibilitySchema = z.object({
  eligible: z.boolean(),
  reason: z.string().optional(),
});
