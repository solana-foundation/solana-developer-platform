import {
  customerHistorySchema,
  customerLedgerSchema,
  EARN_CUSTOMER_STATUSES,
  EARN_CUSTOMER_VIEWS,
  earnCustomerStrategySchema,
  earnCustomerViewTotalsSchema,
} from "@sdp/types/earn-core";
import { earnBalanceReadContextSchema } from "@sdp/types/earn-wire";
import { operationSourceSchema } from "@sdp/types/operations";
import { utcTimestampSchema } from "@sdp/types/timestamps";
import { z } from "zod";
import { successResponseSchema, withOpenApi } from "./base";
import {
  earnLiveDecimalAmountSchema,
  earnStrategiesResponse,
  earnWalletPositionSchema,
  earnWalletPositionSummaryResponse,
} from "./earn";
import {
  EARN_CUSTOMERS_EXAMPLE,
  EARN_DISCOVERY_EXAMPLE,
  EARN_POSITIONS_EXAMPLE,
} from "./earn-examples";

const strategySchema = earnStrategiesResponse.shape.data.shape.strategies.element;
const nullableDate = z.string().datetime().nullable();
const positionCreatedAt = utcTimestampSchema.nullable().openapi({
  description: "Creation time in UTC with milliseconds. Null for a discovered holding.",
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
          jurisdictionRules: z
            .object({
              basis: z.enum(["provider_terms", "provider_screens", "unreviewed"]).openapi({
                description:
                  "`provider_terms` means SDP read the lists from the provider's and the strategy's terms. `provider_screens` means the provider's own KYC/KYB decides eligibility, so only sanctioned countries are listed. `unreviewed` means SDP hasn't reviewed the terms, so only sanctioned countries are listed.",
              }),
              prohibited: z.array(z.string().length(2)).openapi({
                description:
                  "ISO 3166-1 alpha-2 codes where an owner may not be located, resident or organized. Always includes sanctioned countries. A provider that bars part of a country is listed as barring the whole country.",
                example: ["CU", "IR", "KP", "SY", "US"],
              }),
              qualifiedOnly: z.array(z.string().length(2)).openapi({
                description:
                  "ISO 3166-1 alpha-2 codes where the terms admit only qualified, professional or accredited investors.",
                example: [],
              }),
            })
            .openapi({
              description:
                "The strategy's jurisdiction screening rules, from SDP's reading of its terms. Use them to screen your own customers: SDP checks only your organization's declared jurisdiction. They don't describe your organization's access; `capabilities.deposit` does.",
            }),
          rate: z.object({
            value: z.string().nullable().openapi({
              description:
                "Provider-reported APY as a decimal fraction. For example, 0.05 means 5%. Null means unknown.",
            }),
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
                "Whether you can deposit. Preparation still checks wallet eligibility, strategy status and capacity.",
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
                  "Where to verify a wallet before depositing. Null if the issuer doesn't require a check.",
              }),
            depositUnavailableReason: z
              .enum(["catalogue_only", "adapter_unavailable", "region_unavailable"])
              .optional()
              .openapi({
                description:
                  "`catalogue_only` means the strategy is closed to deposits. `adapter_unavailable` means SDP can't build the deposit. `region_unavailable` means the organization's jurisdiction is missing or excluded, or SDP hasn't reviewed the strategy's terms.",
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
      "Whether a direct custody withdrawal qualifies for sponsorship. Check `terms.fees` for the payer.",
  }),
  source: operationSourceSchema,
  strategyId: z.string().optional(),
  createdAt: positionCreatedAt,
  closedAt: positionClosedAt,
  discovered: z.boolean().optional(),
  periodStartedAt: utcTimestampSchema.optional().openapi({
    description:
      "First SDP deposit in the current earnings period. Omitted when costBasis is null. The date can be available before the live value or earnings.",
  }),
  attribution: z
    .object({
      sdpShares: earnLiveDecimalAmountSchema.openapi({
        description: "Shares SDP attributes to deposits made through SDP. Decimal string.",
      }),
      externalShares: earnLiveDecimalAmountSchema.openapi({
        description: "Remaining shares SDP attributes to sources outside SDP. Decimal string.",
      }),
      sdpIntermediateAmount: earnLiveDecimalAmountSchema.openapi({
        description:
          "Intermediate token units SDP attributes to deposits made through SDP. Decimal string.",
      }),
      externalIntermediateAmount: earnLiveDecimalAmountSchema.openapi({
        description:
          "Remaining intermediate token units SDP attributes to outside sources. Decimal string.",
      }),
      sdpTokenValue: earnLiveDecimalAmountSchema.openapi({
        description:
          "Value of the shares and intermediate units attributed to SDP deposits, in the deposit token. Decimal string.",
      }),
      externalTokenValue: earnLiveDecimalAmountSchema.openapi({
        description:
          "Value left after SDP subtracts sdpTokenValue from the full holding value, in the deposit token. Decimal string.",
      }),
      lifetimeEarned: signedDecimalAmount.nullable(),
    })
    .optional()
    .openapi({
      description:
        "SDP's estimate of how much of this holding came from its deposits, including intermediate tokens. Only verified SDP deposits start a period, other units count as external and withdrawals split proportionally. `lifetimeEarned` adds earlier periods and is `null` after an outflow with unknown proceeds. Omitted during settlement, for a stale balance or when ownership or value is unknown.",
    }),
  costBasisKnown: z.boolean().openapi({
    description:
      "False when the purchase history is unknown. Both `costBasis` and `earned` are then null.",
  }),
  costBasis: signedDecimalAmount.nullable().openapi({
    description:
      "Finalized SDP deposits minus their share of payouts since the last full exit, in the deposit token. Can be negative. `null` for incomplete history, pending receipts, unsettled movements, open withdrawals, unreconciled balances or uncertain deposit and payout order. A deposit after a full exit starts a new period.",
    example: "100",
  }),
  earned: signedDecimalAmount.nullable().openapi({
    description:
      "Estimated earnings for this period, `attribution.sdpTokenValue` minus `costBasis`. Can be negative. `null` when either is unknown, when a movement settled in the last 30 seconds, or after an unexplained outflow from a shared holding.",
    example: "0.37",
  }),
});
const suggestedPayoutMintSchema = z.string().nullable().optional().openapi({
  description:
    "The stablecoin this position's deposits were swapped from, a default for a withdrawal's `payoutMint`. null when SDP can't name one. Absent where payout swaps aren't offered.",
});

/** Detail reads attach the floor needed for a paired wallet balance refresh. */
export const earnCorePositionDetailSchema = earnCorePositionSchema.extend({
  balanceReadContext: earnBalanceReadContextSchema.optional(),
  suggestedPayoutMint: suggestedPayoutMintSchema,
});
const summarySchema = earnWalletPositionSummaryResponse.shape.data.shape.summary;
const strategyTotalSchema = summarySchema.shape.totalsByStrategy.element;
const coreTokenTotalSchema = summarySchema.shape.totalsByToken.element.extend({
  sdpTokenValue: earnLiveDecimalAmountSchema.optional().openapi({
    description:
      "Live value attributed to SDP deposits, including intermediate tokens left after a cancellation even when that position has no shares. Omitted unless SDP can determine the value of its deposits in every holding. tokenValue still includes outside units.",
  }),
  costBasis: signedDecimalAmount.nullable().openapi({
    description:
      "Sum of the included positions' net principal. Null if coverage is unknown or any included `costBasis` is null.",
    example: "100",
  }),
  earned: signedDecimalAmount.nullable().openapi({
    description:
      "Counts each wallet's balance in a strategy once, even across positions. Don't sum individual earnings. Null for unknown coverage, missing value or incomplete earnings.",
    example: "0.37",
  }),
});
const summaryPositionSchema = earnWalletPositionSchema.extend({
  createdAt: positionCreatedAt,
  closedAt: positionClosedAt,
  discovered: z.boolean().optional(),
});
const coreSummarySchema = summarySchema.extend({
  costBasisCoverage: z.enum(["complete", "unknown"]).openapi({
    description:
      "`unknown` when any position in scope has `costBasisKnown: false`. Every total's `costBasis` and `earned` is then null.",
  }),
  unknownCostBasisPositionCount: z.number().int().nonnegative(),
  totalsByStrategy: z.array(
    strategyTotalSchema.extend({
      positions: z.array(summaryPositionSchema).optional(),
      totalsByToken: z.array(coreTokenTotalSchema),
    })
  ),
  totalsByToken: z.array(coreTokenTotalSchema),
});

/** Scope totals include the complete selected scope, not just the current position page. */
function positionsPageSchema(position: typeof earnCorePositionSchema, dashboard = false) {
  return successResponseSchema(
    withOpenApi(
      z.object({
        positions: z.array(position),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        balanceReadContext: earnBalanceReadContextSchema.optional(),
        summary: (dashboard
          ? coreSummarySchema.extend({
              customerHistory: customerHistorySchema
                .optional()
                .describe(
                  "With includeCustomerRoutes and owner addresses. Settled flows by position, including closed positions, with project-specific wallet references."
                ),
              customerTotals: z
                .record(z.enum(EARN_CUSTOMER_VIEWS), earnCustomerViewTotalsSchema)
                .optional()
                .describe(
                  "With includeCustomerRoutes. Totals for each Customers view: active wallets hold an open holding or a pending deposit or withdrawal, closed wallets only have closed positions, and all is both."
                ),
            })
          : coreSummarySchema
        ).optional(),
        coverage: z.enum(["sdp_tracked_positions", "integrated_catalogue_positions"]),
        discovery: z
          .object({
            strategyCount: z
              .number()
              .int()
              .nonnegative()
              .describe("Strategies SDP checked for holdings."),
            unavailableStrategyCount: z
              .number()
              .int()
              .nonnegative()
              .describe(
                "Strategies SDP couldn't read. A holding there is unknown, not zero, and `summary` leaves it out."
              ),
          })
          .optional()
          .describe("Present with `discover=true`."),
      }),
      { example: EARN_POSITIONS_EXAMPLE }
    )
  );
}

export const earnPositionsResponseSchema = positionsPageSchema(earnCorePositionSchema);

/** A dashboard list read can opt in to each position's payout suggestion. */
export const earnDashboardPositionsResponseSchema = positionsPageSchema(
  earnCorePositionSchema.extend({
    suggestedPayoutMint: suggestedPayoutMintSchema.openapi({
      description:
        "With includePayoutSuggestions=true, as a position detail read returns it. Absent otherwise.",
    }),
  }),
  true
);

export const earnCustomersResponseSchema = successResponseSchema(
  withOpenApi(
    z.object({
      customers: z.array(
        z.object({
          ownerAddress: z.string(),
          reference: z
            .string()
            .nullable()
            .describe("The wallet's customer reference in this project, or null."),
          status: z
            .enum(EARN_CUSTOMER_STATUSES)
            .describe(
              "active while the wallet has an open holding or a pending deposit or withdrawal; closed once every position has closed."
            ),
          strategies: z
            .array(earnCustomerStrategySchema)
            .describe(
              "Every strategy that puts the wallet in this view: an open holding or watch, a pending record under active, any record under closed and all. Can name one with no entry in positions."
            ),
          positions: z
            .array(summaryPositionSchema)
            .describe(
              "Open holdings with live values. A holding whose live read failed has no shares or tokenValue; one the read proves empty is left out."
            ),
          history: z
            .array(customerLedgerSchema)
            .describe("Every ledger record of this wallet, tracked and watched, closed included."),
        })
      ),
      total: z
        .number()
        .int()
        .nonnegative()
        .describe(
          "Wallets the view and filters select, across all pages. Can change between pages as wallets open and close."
        ),
      nextCursor: z
        .string()
        .nullable()
        .describe("Pass it back unchanged as cursor for the next page. Null on the last page."),
    }),
    { example: EARN_CUSTOMERS_EXAMPLE }
  )
);
