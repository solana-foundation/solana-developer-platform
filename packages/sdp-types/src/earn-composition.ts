import { z } from "zod";

export const EARN_COMPOSITION_REFRESH_MINUTES = 5;

/**
 * A healthy worker refreshes every EARN_COMPOSITION_REFRESH_MINUTES, but the
 * snapshot's own markers can lag that: `fetchedAt`/`asOf` only moves when a
 * refresh SUCCEEDS, and an outage keeps the previous one. Judging staleness at
 * the interval itself would brand an ordinary outage-delayed snapshot stale one
 * run after it was fresh, so the threshold gets one full interval of headroom.
 * Shared so every composition surface judges staleness alike.
 */
export const EARN_COMPOSITION_STALE_MINUTES = EARN_COMPOSITION_REFRESH_MINUTES * 2;

/**
 * The `reserve` (and `marketName`) of a holding the provider values off-chain
 * as one line, with no published name of its own. Producers report it under
 * this id and the dashboard labels it.
 */
export const EARN_COMPOSITION_OFF_CHAIN_RESERVE = "off-chain";

/** Percent units, not a fraction: "90" means 90% of all vault assets. */
export const earnCompositionPercentageSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i)
  .refine((value) => Number.isFinite(Number(value)) && Number(value) <= 100);

/** Cumulative vault-wide commitments, never a quote for one investor. */
export const earnLiquidityScheduleSchema = z.array(
  z.object({
    date: z.iso.date().describe("Provider settlement deadline, in US Eastern time for Plume."),
    businessDays: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "Provider's business-day tier; null means a date-based deadline. Never infer this from the date."
      ),
    liquidityUsd: z
      .number()
      .finite()
      .nonnegative()
      .describe(
        "Cumulative USD redemption liquidity across the whole vault by this deadline. Do not add tiers together."
      ),
  })
);

/** Actual underlying allocations, including liquid capital held by the vault. */
export const earnVaultCompositionSchema = z.object({
  asOf: z.iso
    .datetime()
    .describe(
      "Provider observation time, or read start when none is supplied; use this to assess staleness."
    ),
  allocations: z.array(
    z.object({
      reserve: z
        .string()
        .min(1)
        .describe("Provider holding identifier: lending reserve address or underlying asset slug."),
      marketName: z.string().min(1).describe("Lending market or underlying asset name."),
      actualPct: earnCompositionPercentageSchema.describe(
        "Actual percentage of reported vault assets allocated to this holding, not its target weight or APY."
      ),
    })
  ),
  unallocated: z.object({
    pct: earnCompositionPercentageSchema.describe(
      "Percentage of reported vault assets held as liquid assets rather than allocated to yield holdings. Not necessarily available for instant redemption."
    ),
  }),
  liquiditySchedule: earnLiquidityScheduleSchema
    .optional()
    .describe(
      "Provider-reported cumulative redemption commitments. Absent means unavailable; an empty schedule means no published tiers."
    ),
  withdrawalMinimumHours: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe(
      "Minimum waiting period for the default standard redemption window. Eligibility only, not guaranteed settlement or cross-chain delivery."
    ),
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
