import { z } from "zod";

const feeBpsSchema = z.number().int().nonnegative();

/**
 * What a strategy's provider publishes about it, read from its catalogue metadata by
 * `earnStrategyFacts`. Null means the provider publishes none, never zero.
 */
export const earnStrategyFactsSchema = z.object({
  tvlUsd: z
    .string()
    .regex(/^\d+(\.\d+)?$/)
    .nullable()
    .describe(
      "Total value locked in US dollars, as the provider last reported it. Decimal string. `null` when it reports none."
    ),
  curator: z
    .string()
    .min(1)
    .nullable()
    .describe(
      "ID of the strategy's curator, such as `jupiter`. New values can appear. `null` when the provider names none."
    ),
  managementFeeBps: feeBpsSchema
    .nullable()
    .describe(
      "Yearly fee on the balance, in basis points: `100` is 1% a year. `0` means no fee. `null` when the provider publishes none."
    ),
  performanceFeeBps: feeBpsSchema
    .nullable()
    .describe(
      "Fee on earnings, in basis points: `1000` is 10% of earnings. `0` means no fee. `null` when the provider publishes none."
    ),
});
export type EarnStrategyFacts = z.infer<typeof earnStrategyFactsSchema>;

/** A strategy whose provider publishes none of them. */
export const UNPUBLISHED_EARN_STRATEGY_FACTS = {
  tvlUsd: null,
  curator: null,
  managementFeeBps: null,
  performanceFeeBps: null,
} as const satisfies EarnStrategyFacts;
