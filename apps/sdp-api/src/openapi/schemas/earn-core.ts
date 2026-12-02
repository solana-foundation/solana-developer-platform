import { earnBalanceReadContextSchema } from "@sdp/types/earn-wire";
import { operationSourceSchema } from "@sdp/types/operations";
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
            depositUnavailableReason: z
              .enum(["catalogue_only", "adapter_unavailable", "region_unavailable"])
              .optional()
              .openapi({
                description:
                  "Why deposit is false. catalogue_only: listed for discovery only. adapter_unavailable: SDP cannot build deposits for this provider. region_unavailable: the provider's terms don't admit your organization's declared jurisdiction, so a deposit returns 403 FORBIDDEN.",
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
  feeSponsored: z.boolean(),
  source: operationSourceSchema,
  strategyId: z.string().optional(),
  createdAt: nullableDate,
  discovered: z.boolean().optional(),
  costBasisKnown: z.boolean(),
});
/** Detail reads attach the floor needed for a paired wallet balance refresh. */
export const earnCorePositionDetailSchema = earnCorePositionSchema.extend({
  balanceReadContext: earnBalanceReadContextSchema.optional(),
});
const summarySchema = earnWalletPositionSummaryResponse.shape.data.shape.summary;
const strategyTotalSchema = summarySchema.shape.totalsByStrategy.element;
const coreSummarySchema = summarySchema.extend({
  costBasisCoverage: z.enum(["complete", "unknown"]),
  unknownCostBasisPositionCount: z.number().int().nonnegative(),
  totalsByStrategy: z.array(
    strategyTotalSchema.extend({
      positions: z
        .array(
          earnWalletPositionSchema.extend({
            createdAt: nullableDate,
            discovered: z.boolean().optional(),
          })
        )
        .optional(),
    })
  ),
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
