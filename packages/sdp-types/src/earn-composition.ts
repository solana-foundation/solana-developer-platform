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
  .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/)
  .refine((value) => Number.isFinite(Number(value)) && Number(value) <= 100);

/** Cumulative vault-wide commitments, never a quote for one investor. */
export const earnLiquidityScheduleSchema = z.array(
  z.object({
    date: z.iso.date().describe("Provider settlement deadline, on its business calendar."),
    businessDays: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "The provider's business-day tier. `null` means the deadline is a date. Never work this out from it."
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
      "When the provider observed the holdings, or when SDP's read began if it gives no time. Use it to judge staleness."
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
      "Cumulative redemption commitments the provider reports. Absent means unavailable. An empty schedule means no published tiers."
    ),
  withdrawalMinimumHours: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe(
      "Shortest wait in the default redemption window. It sets eligibility only, so settlement and cross-chain delivery can take longer."
    ),
});

export const earnCachedVaultCompositionSchema = earnVaultCompositionSchema.extend({
  fetchedAt: z.iso
    .datetime()
    .describe(
      "SDP's last successful fetch, about every five minutes. During an outage, the previous snapshot and times stay."
    ),
});

export type EarnVaultComposition = z.infer<typeof earnVaultCompositionSchema>;
export type EarnCachedVaultComposition = z.infer<typeof earnCachedVaultCompositionSchema>;
