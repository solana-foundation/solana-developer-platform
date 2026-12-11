import { earnBalanceReadContextSchema } from "@sdp/types/earn-wire";
import { operationSourceSchema } from "@sdp/types/operations";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import { z } from "zod";
import { successResponseSchema, withOpenApi } from "./base";
import {
  earnStrategiesResponse,
  earnWalletPositionSchema,
  earnWalletPositionSummaryResponse,
} from "./earn";
import { EARN_DISCOVERY_EXAMPLE, EARN_POSITIONS_EXAMPLE } from "./earn-examples";

const strategySchema = earnStrategiesResponse.shape.data.shape.strategies.element;
const nullableDate = z.string().datetime().nullable();
const positionCreatedAt = utcTimestampSchema.nullable().openapi({
  description:
    "Creation time in UTC with milliseconds. Null for a discovered holding or when SDP cannot read the creation time.",
});
const positionClosedAt = utcTimestampSchema.nullable().openapi({
  description: "Closure time in UTC with milliseconds, when known.",
});
/** Ledger figures can be negative, unlike live balances. */
const signedDecimalAmount = z
  .string()
  .max(128)
  .regex(/^-?\d+(\.\d+)?$/);

/** Discovery exposes one strategy catalogue with explicit rates and capabilities. */
export const earnDiscoveryResponseSchema = successResponseSchema(
  withOpenApi(
    earnStrategiesResponse.shape.data.extend({
      strategies: z.array(
        strategySchema.extend({
          rate: z.object({
            value: z.string().nullable(),
            measure: z.literal("apy"),
            basis: z.literal("provider_reported"),
            observedAt: nullableDate.openapi({
              description: "When the rate was observed. Null when that time is unknown.",
            }),
            source: z.object({ provider: z.string(), providerReference: z.string() }),
          }),
          capabilities: z.object({
            deposit: z.boolean().openapi({
              description:
                "Whether SDP can deposit into this strategy. Whether a given deposit is accepted (strategy paused, vault cap, wallet eligibility) is checked when you prepare it with POST /v1/earn/deposit.",
            }),
            withdraw: z.boolean(),
            depositEligibilityOnboarding: z
              .object({
                label: z.string().openapi({
                  description: "The issuer's display name, as onboarding guidance quotes it.",
                }),
                url: z.url({ protocol: /^https$/ }).openapi({
                  description: "The issuer's onboarding URL for KYC/KYB and wallet whitelisting.",
                }),
              })
              .nullable()
              .openapi({
                description:
                  "The issuer's onboarding destination when deposits require a live wallet eligibility check. Null means the provider applies no eligibility gate. The check runs when preparing a deposit with POST /v1/earn/deposit; an unverified wallet is refused.",
              }),
            depositUnavailableReason: z
              .enum(["catalogue_only", "adapter_unavailable", "region_unavailable"])
              .optional()
              .openapi({
                description:
                  "Why deposit is false. catalogue_only: not offered for deposits, including a mainnet strategy below the $10M provider-reported USD TVL floor or without valid TVL. adapter_unavailable: SDP cannot build deposits for this provider. region_unavailable: the provider's terms don't admit your organization's declared jurisdiction, so a deposit returns 403 FORBIDDEN.",
              }),
          }),
        })
      ),
    }),
    { example: EARN_DISCOVERY_EXAMPLE }
  )
);

/** Canonical position resource shared by collection and detail reads. */
export const earnCorePositionSchema = earnWalletPositionSchema.omit({ ownerAddress: true }).extend({
  feeSponsored: z.boolean().openapi({
    description:
      "Whether SDP can sponsor a custody-wallet withdrawal from this position for your project. Check the prepared operation's terms.fees for the actual payer.",
  }),
  source: operationSourceSchema,
  strategyId: z.string().optional(),
  createdAt: positionCreatedAt,
  closedAt: positionClosedAt,
  discovered: z.boolean().optional(),
  costBasisKnown: z.boolean().openapi({
    description:
      "`false` when SDP doesn't know what was paid for the holding, as for one found with `discover=true`. Its `costBasis` and `earned` are then null.",
  }),
  costBasis: signedDecimalAmount.nullable().openapi({
    description:
      "Net principal in the deposit token (`tokenMint`). It's finalized deposits minus observed withdrawal payouts, so it goes negative once payouts exceed deposits. Null, never zero, while SDP can't state it exactly. That happens when `costBasisKnown` is `false`, a deposit or payout amount isn't observed yet, a movement is still settling, or a queued withdrawal is open.",
    example: "100",
  }),
  earned: signedDecimalAmount.nullable().openapi({
    description:
      "What the position has earned, in the deposit token. It's the live value, `tokenValue` plus any `parIntermediate.tokenValue`, minus `costBasis`. After a full exit the position leaves the list, and a detail read with `afterMovementIds` shows the yield it realized. The refresh right after the exit still returns null, since that movement just settled. A loss makes it negative. Null when `costBasis` is null, the live value is unavailable, or a movement settled in the last 30 seconds, before the live value can reflect it. The live value is the wallet's whole balance in the strategy, so shares moved in or out of the wallet outside this position shift `earned` by their value. Two positions on the same wallet and strategy each subtract their own `costBasis` from that whole value.",
    example: "0.37",
  }),
});
/** Detail reads attach the floor needed for a paired wallet balance refresh. */
export const earnCorePositionDetailSchema = earnCorePositionSchema.extend({
  balanceReadContext: earnBalanceReadContextSchema.optional(),
});
const summarySchema = earnWalletPositionSummaryResponse.shape.data.shape.summary;
const strategyTotalSchema = summarySchema.shape.totalsByStrategy.element;
const coreTokenTotalSchema = summarySchema.shape.totalsByToken.element.extend({
  costBasis: signedDecimalAmount.nullable().openapi({
    description:
      "Total `costBasis` of the positions this total covers. Null while `costBasisCoverage` is `unknown` or any covered position's `costBasis` is null.",
    example: "100",
  }),
  earned: signedDecimalAmount.nullable().openapi({
    description:
      "Total `earned` across the covered holdings: their live value minus their total `costBasis`. Two positions on the same wallet and strategy share one balance, and the total counts it once against both positions' `costBasis`, so adding up `positions[].earned` doesn't reproduce it. Null while `costBasisCoverage` is `unknown`, any covered position's `earned` is null, or `tokenValue` is absent.",
    example: "0.37",
  }),
});
const coreSummarySchema = summarySchema.extend({
  costBasisCoverage: z.enum(["complete", "unknown"]).openapi({
    description:
      "`unknown` when any position in scope has `costBasisKnown: false`. Every total's `costBasis` and `earned` is then null.",
  }),
  unknownCostBasisPositionCount: z.number().int().nonnegative(),
  totalsByStrategy: z.array(
    strategyTotalSchema.extend({
      positions: z
        .array(
          earnWalletPositionSchema.extend({
            createdAt: positionCreatedAt,
            closedAt: positionClosedAt,
            discovered: z.boolean().optional(),
          })
        )
        .optional(),
      totalsByToken: z.array(coreTokenTotalSchema),
    })
  ),
  totalsByToken: z.array(coreTokenTotalSchema),
});

/** Scope totals include the complete selected scope, not just the current position page. */
export const earnPositionsResponseSchema = successResponseSchema(
  withOpenApi(
    z.object({
      positions: z.array(earnCorePositionSchema),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
      balanceReadContext: earnBalanceReadContextSchema.optional(),
      summary: coreSummarySchema.optional(),
      coverage: z.enum(["sdp_tracked_positions", "integrated_catalogue_positions"]),
      discovery: z
        .object({
          strategyCount: z.number().int().nonnegative(),
          unavailableStrategyCount: z.number().int().nonnegative(),
        })
        .optional(),
    }),
    { example: EARN_POSITIONS_EXAMPLE }
  )
);
