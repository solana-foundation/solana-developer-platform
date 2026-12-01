import { z } from "zod";

/** Provider requirements describe the participant, never a wallet's approval. */
export const earnStrategyParticipationSchema = z
  .object({
    requiresKyc: z
      .boolean()
      .nullable()
      .describe(
        "Whether the investing participant must complete KYC. False means verified not required; null means unknown or conditional."
      ),
    requiresKyb: z
      .boolean()
      .nullable()
      .describe(
        "Whether the investing business must complete KYB. False means verified not required; null means unknown or conditional."
      ),
    geographicallyRestricted: z
      .boolean()
      .nullable()
      .describe(
        "Whether provider terms restrict participation by geography. This does not mean SDP enforces IP geofencing; null means unknown or conditional."
      ),
    termsUrl: z
      .url({ protocol: /^https$/, hostname: /^.+$/ })
      .nullable()
      .describe(
        "HTTPS provider or strategy terms and conditions URL with a hostname; null when unverified."
      ),
  })
  .strict();

/** Resolved informational requirements, independent of live deposit admission. */
export type EarnStrategyParticipation = z.infer<typeof earnStrategyParticipationSchema>;

/** Unknown requirements must never imply unrestricted or unverified access. */
export const UNKNOWN_EARN_STRATEGY_PARTICIPATION = {
  requiresKyc: null,
  requiresKyb: null,
  geographicallyRestricted: null,
  termsUrl: null,
} as const satisfies EarnStrategyParticipation;
