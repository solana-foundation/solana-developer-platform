import { earnCachedVaultCompositionSchema } from "@sdp/types/earn-composition";
import type {
  EarnCorePosition,
  EarnCorePositionSummary,
  EarnCustomersResponse,
  EarnDiscoveryResponse,
  EarnPositionsResponse,
} from "@sdp/types/earn-core";
import {
  customerLedgerSchema,
  EARN_CUSTOMER_STATUSES,
  earnCustomerStrategySchema,
  earnCustomerViewTotalsSchema,
} from "@sdp/types/earn-core";
import { earnStrategyParticipationSchema } from "@sdp/types/earn-participation";
import { earnBalanceReadContextSchema } from "@sdp/types/earn-wire";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { z } from "zod";

const slippage = z.object({ quoteRequired: z.literal(true), defaultToleranceBps: z.number() });
// A withdrawal may accept a tolerance without applying one by default.
const withdrawalSlippage = z.object({
  quoteRequired: z.literal(true),
  defaultToleranceBps: z.number().nullable(),
});
const intermediate = z.object({
  mint: z.string(),
  amount: z.string(),
  withdrawableAmount: z.string(),
  tokenValue: z.string(),
});

const positionFields = {
  id: z.string(),
  provider: z.string(),
  providerReference: z.string(),
  label: z.string(),
  tokenMint: z.string(),
  shareMint: z.string(),
  createdAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  shares: z.string().optional(),
  withdrawableShares: z.string().optional(),
  unlockTimestamp: z.string().nullable().optional(),
  tokenValue: z.string().optional(),
  parIntermediate: intermediate.optional(),
};

const ledgerFigure = z.string().nullable();

const tokenTotal = z.object({
  tokenMint: z.string(),
  walletCount: z.number().int().nonnegative(),
  positionCount: z.number().int().nonnegative(),
  unavailablePositionCount: z.number().int().nonnegative(),
  tokenValue: z.string().optional(),
  sdpTokenValue: z.string().optional(),
  costBasis: ledgerFigure,
  earned: ledgerFigure,
});

export const earnCoreSummarySchema: z.ZodType<EarnCorePositionSummary> = z.object({
  customerTotals: z
    .object({
      active: earnCustomerViewTotalsSchema,
      closed: earnCustomerViewTotalsSchema,
      all: earnCustomerViewTotalsSchema,
    })
    .optional(),
  costBasisCoverage: z.enum(["complete", "unknown"]),
  unknownCostBasisPositionCount: z.number().int().nonnegative(),
  walletCount: z.number().int().nonnegative(),
  positionCount: z.number().int().nonnegative(),
  unavailablePositionCount: z.number().int().nonnegative(),
  totalsByStrategy: z.array(
    z.object({
      provider: z.string(),
      providerReference: z.string(),
      label: z.string(),
      walletCount: z.number().int().nonnegative(),
      positionCount: z.number().int().nonnegative(),
      totalsByToken: z.array(tokenTotal),
    })
  ),
  totalsByToken: z.array(tokenTotal),
});

const summaryPosition = z.object({
  ...positionFields,
  ownerAddress: z.string(),
  discovered: z.boolean().optional(),
});

export const earnCustomersResponseSchema: z.ZodType<EarnCustomersResponse> = z.object({
  customers: z.array(
    z.object({
      ownerAddress: z.string(),
      reference: z.string().nullable(),
      status: z.enum(EARN_CUSTOMER_STATUSES),
      strategies: z.array(earnCustomerStrategySchema),
      positions: z.array(summaryPosition),
      history: z.array(customerLedgerSchema),
    })
  ),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});

/** Detail and list reads validate the same position without fabricating unknown values. */
export const earnCorePositionSchema: z.ZodType<EarnCorePosition> = z.looseObject({
  ...positionFields,
  source: z.union([
    z.strictObject({ walletId: z.string() }),
    z.strictObject({ ownerAddress: z.string() }),
  ]),
  strategyId: z.string().optional(),
  discovered: z.boolean().optional(),
  costBasisKnown: z.boolean(),
  periodStartedAt: z.string().optional(),
  attribution: z
    .object({
      sdpShares: z.string(),
      externalShares: z.string(),
      sdpIntermediateAmount: z.string(),
      externalIntermediateAmount: z.string(),
      sdpTokenValue: z.string(),
      externalTokenValue: z.string(),
      lifetimeEarned: ledgerFigure,
    })
    .optional(),
  costBasis: ledgerFigure,
  earned: ledgerFigure,
  balanceReadContext: earnBalanceReadContextSchema.optional(),
  feeSponsored: z.boolean(),
  suggestedPayoutMint: z.string().nullable().optional(),
});

/** Runtime validation keeps an invalid or older response from hiding holdings. */
export const earnPositionsResponseSchema: z.ZodType<EarnPositionsResponse> = z.object({
  positions: z.array(earnCorePositionSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  balanceReadContext: earnBalanceReadContextSchema.optional(),
  summary: earnCoreSummarySchema.optional(),
  coverage: z.enum(["sdp_tracked_positions", "integrated_catalogue_positions"]),
  discovery: z
    .object({
      strategyCount: z.number().int().nonnegative(),
      unavailableStrategyCount: z.number().int().nonnegative(),
    })
    .optional(),
});

/** Discovery retains canonical strategy identity and rate units at the client boundary. */
export const earnDiscoveryResponseSchema: z.ZodType<EarnDiscoveryResponse> = z.object({
  strategies: z.array(
    z.looseObject({
      ...earnStrategyParticipationSchema.shape,
      id: z.string(),
      provider: z.string(),
      providerReference: z.string(),
      name: z.string(),
      sourceKind: z.enum(["defi", "rwa"]),
      underlyingSource: z.string().optional(),
      depositMints: z.array(z.string()),
      shareMint: z.string().optional(),
      apyType: z.enum(["fixed", "variable"]),
      currentApy: z.string().optional(),
      liquidityTerm: z.enum(["instant", "delayed"]),
      redemptionDelayDays: z.number().optional(),
      composition: earnCachedVaultCompositionSchema.optional(),
      riskMetadata: z.record(z.string(), z.unknown()).optional(),
      status: z.enum(["active", "paused", "deprecated"]),
      depositSlippage: slippage.nullable(),
      withdrawalSlippage: withdrawalSlippage.nullable(),
      hostCluster: z.enum(SOLANA_CLUSTERS),
      fundable: z.boolean(),
      feeSponsored: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
      rate: z.object({
        value: z.string().nullable(),
        measure: z.literal("apy"),
        basis: z.literal("provider_reported"),
        observedAt: z.string().nullable(),
        source: z.object({ provider: z.string(), providerReference: z.string() }),
      }),
      capabilities: z.object({
        deposit: z.boolean(),
        withdraw: z.boolean(),
        // An API-only rollback omits this field entirely; absence is an
        // ungated shelf, and supplied values still validate as https.
        depositEligibilityOnboarding: z
          .object({ label: z.string(), url: z.url({ protocol: /^https$/ }) })
          .nullable()
          .optional(),
        depositUnavailableReason: z
          .enum(["catalogue_only", "adapter_unavailable", "region_unavailable"])
          .optional(),
      }),
    })
  ),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});
