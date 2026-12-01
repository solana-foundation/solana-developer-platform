import { z } from "zod";

export const EARN_COMPOSITION_REFRESH_MINUTES = 5;

/** Percent units, not a fraction: "90" means 90% of all vault assets. */
export const earnCompositionPercentageSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i)
  .refine((value) => Number.isFinite(Number(value)) && Number(value) <= 100);

/** Actual lending reserve allocation, including capital held idle by the vault. */
export const earnVaultCompositionSchema = z.object({
  asOf: z.iso.datetime().describe("Provider observation time; use this to assess staleness."),
  allocations: z.array(
    z.object({
      reserve: z.string().min(1),
      marketName: z.string().min(1),
      actualPct: earnCompositionPercentageSchema.describe(
        "Actual percentage of total vault assets allocated to this lending reserve, not its target weight or APY."
      ),
    })
  ),
  unallocated: z.object({
    pct: earnCompositionPercentageSchema.describe(
      "Percentage of vault assets held idle rather than allocated to lending reserves."
    ),
  }),
});

export const earnCachedVaultCompositionSchema = earnVaultCompositionSchema.extend({
  fetchedAt: z.iso
    .datetime()
    .describe(
      "Last successful fetch by SDP. Refreshed about every five minutes; outages retain the previous snapshot and timestamps."
    ),
});

export type EarnVaultComposition = z.infer<typeof earnVaultCompositionSchema>;
export type EarnCachedVaultComposition = z.infer<typeof earnCachedVaultCompositionSchema>;
