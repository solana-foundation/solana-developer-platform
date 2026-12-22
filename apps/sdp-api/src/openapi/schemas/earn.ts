import { earnCachedVaultCompositionSchema } from "@sdp/types/earn-composition";
import { earnStrategyParticipationSchema } from "@sdp/types/earn-participation";
import { z } from "zod";
import { errorResponseSchema, isoDateTimeSchema, successResponseSchema } from "./base";
import {
  EARN_DEVNET_USDC_MINT,
  EARN_EXAMPLE_IDS,
  EARN_EXAMPLE_VAULT,
  EARN_OWNER_ADDRESS_EXAMPLE,
  EARN_STRATEGY_EXAMPLE,
} from "./earn-examples";

/** A provider capability unavailable through the core contract. */
export const earnNotImplementedErrorResponseSchema = errorResponseSchema.extend({
  error: errorResponseSchema.shape.error.extend({ code: z.literal("NOT_IMPLEMENTED") }),
});

const earnOwnerAddressFieldSchema = z.string().openapi({
  description: "The wallet owner's Solana address.",
  example: EARN_OWNER_ADDRESS_EXAMPLE,
});
const earnOwnerAddressSchema = earnOwnerAddressFieldSchema;

const earnStrategySlippagePolicySchema = z
  .object({
    quoteRequired: z.literal(true).openapi({
      description: "Preparation reads a live quote before building this direction.",
    }),
    defaultToleranceBps: z.number().int().openapi({
      description:
        "Suggested tolerance in basis points. Core preparation derives the protection floor.",
      example: 50,
    }),
  })
  .openapi({
    description:
      "This direction's builder requires a quote-derived protection floor rather than " +
      "accepting an implicit tolerance.",
  });

const earnStrategyWithdrawalSlippagePolicySchema = z
  .object({
    quoteRequired: z.literal(true).openapi({
      description: "Preparation reads a live quote before building an instant withdrawal.",
    }),
    defaultToleranceBps: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "Tolerance in basis points applied when you omit `slippageBps`. `null` sets no payout " +
          "minimum unless you send `slippageBps`.",
        example: null,
      }),
  })
  .openapi({
    description:
      "This strategy's instant withdrawal can enforce a quote-derived payout minimum on chain.",
  });

const earnStrategySchema = z
  .object({
    ...earnStrategyParticipationSchema.shape,
    id: z.string().openapi({
      description: "The strategy's ID. Pass it as `strategyId` to prepare a deposit.",
      example: EARN_EXAMPLE_IDS.strategy,
    }),
    provider: z.string().openapi({
      description: "Open provider id (e.g. `kamino`, `veda`).",
      example: "kamino",
    }),
    providerReference: z.string().openapi({
      description:
        "The strategy's onchain address at the provider, such as a vault. It " +
        "identifies the instrument. Never send funds to it.",
      example: EARN_EXAMPLE_VAULT.providerReference,
    }),
    name: z.string().openapi({
      description:
        "Display title. Kamino vaults use a saved title from the provider website when " +
        "available, otherwise the provider-supplied catalogue name. Titles are not updated automatically.",
      example: EARN_EXAMPLE_VAULT.label,
    }),
    sourceKind: z.enum(["defi", "rwa"]).openapi({
      description: "Where the yield comes from: onchain DeFi or real-world assets.",
    }),
    underlyingSource: z.string().optional().openapi({
      description: "Open id of the underlying protocol or fund, when the provider reports one.",
      example: "kamino",
    }),
    depositMints: z.array(z.string()).openapi({
      description: "Mints the strategy accepts directly. The first is the deposit token.",
      example: [EARN_DEVNET_USDC_MINT],
    }),
    shareMint: z.string().optional().openapi({
      description: "The share token a deposit mints, when the strategy has one.",
      example: EARN_EXAMPLE_VAULT.shareMint,
    }),
    apyType: z.enum(["variable", "fixed"]),
    currentApy: z
      .string()
      .optional()
      .openapi({
        description:
          'Latest observed APY as a decimal ratio string (`"0.062"` = 6.2%), refreshed about ' +
          "every five minutes. Absent when the provider reports none.",
        example: "0.062",
      }),
    liquidityTerm: z.enum(["instant", "delayed"]),
    redemptionDelayDays: z.number().optional().openapi({
      description: "For `delayed` liquidity: the provider's stated redemption delay.",
      example: 2,
    }),
    composition: earnCachedVaultCompositionSchema
      .optional()
      .describe(
        "Cached actual vault holdings. Available for mainnet Kamino vaults after a successful refresh. Uses a five-minute refresh schedule; asOf and fetchedAt remain unchanged during an outage. Not an execution quote."
      ),
    riskMetadata: z
      .object({
        curator: z.string().optional().openapi({ example: "jupiter" }),
        riskTier: z.string().optional(),
        frameworkUrl: z.string().optional(),
      })
      .passthrough()
      .optional()
      .openapi({
        description:
          "Curator and risk framework metadata, as published by the provider. Curators " +
          "publish heterogeneous frameworks, so this is an open shape.",
      }),
    status: z.enum(["active", "paused", "deprecated"]).openapi({
      description: "The strategy's lifecycle. Only `active` strategies accept new " + "deposits.",
    }),
    depositSlippage: earnStrategySlippagePolicySchema.nullable().openapi({
      description:
        "Quote protection supported for deposits. Preparation derives the minimum shares from the live quote and chosen tolerance.",
    }),
    withdrawalSlippage: earnStrategyWithdrawalSlippagePolicySchema.nullable().openapi({
      description:
        "Slippage policy for instant withdrawals. A null policy means the strategy cannot enforce a minimum payout. Check the selected option’s minimum before signing.",
    }),
    hostCluster: z.enum(["devnet", "mainnet-beta"]).openapi({
      description: "The cluster the strategy runs on.",
    }),
    fundable: z.boolean().openapi({
      description:
        "Whether the strategy exists on your project's cluster. `false` means a " +
        "deposit can never work from this project. `true` alone isn't enough: " +
        "the strategy must also be `active`.",
    }),
    feeSponsored: z.boolean().openapi({
      description:
        "Whether a direct custody deposit qualifies for sponsorship. Swaps qualify separately. Check `terms.fees` for the payer.",
    }),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
  })
  .openapi({
    description:
      "One strategy in the catalog. Participation requirements come from provider defaults.",
    example: EARN_STRATEGY_EXAMPLE,
  });

export const earnStrategiesResponse = successResponseSchema(
  z.object({
    strategies: z.array(earnStrategySchema),
    total: z.number().int().openapi({
      description: "Total rows visible to the caller across all pages.",
      example: 6,
    }),
    page: z.number().int().openapi({ example: 1 }),
    pageSize: z.number().int().openapi({ example: 20 }),
  })
);

export const earnLiveDecimalAmountSchema = z
  .string()
  .max(128)
  .regex(/^\d+(\.\d+)?$/)
  .openapi({
    description: "Live decimal string from the vault provider. Never a float.",
    example: "25.42",
  });

export const earnWalletPositionSchema = z
  .object({
    id: z.string().openapi({ example: EARN_EXAMPLE_IDS.position }),
    ownerAddress: earnOwnerAddressFieldSchema,
    provider: z.string().openapi({ example: "kamino" }),
    providerReference: z.string().openapi({
      description: "The strategy's onchain address.",
      example: EARN_EXAMPLE_VAULT.providerReference,
    }),
    label: z.string().openapi({
      description:
        "Display title. Kamino holdings use a saved website title when available, " +
        "otherwise the stored position label.",
      example: EARN_EXAMPLE_VAULT.label,
    }),
    tokenMint: z.string().openapi({ example: EARN_DEVNET_USDC_MINT }),
    shareMint: z.string().openapi({ example: EARN_EXAMPLE_VAULT.shareMint }),
    createdAt: isoDateTimeSchema,
    closedAt: isoDateTimeSchema.nullable(),
    shares: earnLiveDecimalAmountSchema.optional().openapi({
      description:
        "Live share balance. Absent when the live read is unavailable, instead of zero. A list that covers several wallets counts each wallet's associated token account for the share mint, plus staked shares.",
    }),
    withdrawableShares: earnLiveDecimalAmountSchema.optional().openapi({
      description:
        "Estimated shares available to withdraw now, subject to the route's limits. Absent when the live read is unavailable.",
    }),
    unlockTimestamp: z
      .string()
      .regex(/^\d+$/)
      .nullable()
      .optional()
      .openapi({
        description:
          "Unix time, in seconds, when locked shares become withdrawable. Null or " +
          "absent when no lock applies. To tell an unavailable read apart, check " +
          "`shares`.",
        example: "1789722000",
      }),
    tokenValue: earnLiveDecimalAmountSchema.optional().openapi({
      description:
        "Value in the deposit token. A whole-position quote includes spread and price impact, so don't scale it to smaller amounts. If pricing fails, this field can be absent even when shares are available.",
    }),
    parIntermediate: z
      .object({
        mint: z.string(),
        amount: earnLiveDecimalAmountSchema,
        withdrawableAmount: earnLiveDecimalAmountSchema.openapi({
          description: "Zero while the provider has frozen the token account.",
        }),
        tokenValue: earnLiveDecimalAmountSchema.openapi({
          description: "Value in the position's deposit token (`tokenMint`).",
        }),
      })
      .optional()
      .openapi({
        description:
          "Intermediate tokens held outside an open redemption request. Excluded from `tokenValue` and omitted when the balance is zero.",
      }),
  })
  .openapi({ description: "One wallet's position in a strategy." });

const earnWalletTokenTotalSchema = z.object({
  tokenMint: z.string().openapi({ example: EARN_DEVNET_USDC_MINT }),
  walletCount: z.number().int().nonnegative(),
  positionCount: z.number().int().nonnegative(),
  unavailablePositionCount: z.number().int().nonnegative(),
  tokenValue: earnLiveDecimalAmountSchema.optional().openapi({
    description:
      "Exact live total in the deposit token (`tokenMint`). It sums the positions' `tokenValue` " +
      "and any `parIntermediate.tokenValue`, a dollar figure at par. Absent when any " +
      "contributing position is unavailable, so a partial total never looks complete.",
  }),
});

const earnWalletStrategyTotalSchema = z.object({
  provider: z.string().openapi({ example: "kamino" }),
  providerReference: z.string().openapi({
    example: EARN_EXAMPLE_VAULT.providerReference,
  }),
  label: z.string().openapi({
    description:
      "Display title. Kamino holdings use a saved website title when available, " +
      "otherwise the stored position label.",
    example: EARN_EXAMPLE_VAULT.label,
  }),
  ownerAddresses: z.array(earnOwnerAddressSchema).optional().openapi({
    description:
      "Wallets included in this total. Returned only with `includeOwnerAddresses=true`. Treat addresses as personal data.",
  }),
  positions: z
    .array(earnWalletPositionSchema)
    .optional()
    .openapi({
      description:
        "Complete live positions contributing to this strategy total. Present only when the " +
        "request passes `includePositions=true` with `includeOwnerAddresses=true`. Use it " +
        "instead of one live request per owner.",
    }),
  walletCount: z.number().int().nonnegative(),
  positionCount: z.number().int().nonnegative(),
  totalsByToken: z.array(earnWalletTokenTotalSchema),
});

export const earnWalletPositionSummaryResponse = successResponseSchema(
  z.object({
    summary: z.object({
      walletCount: z.number().int().nonnegative(),
      positionCount: z.number().int().nonnegative(),
      unavailablePositionCount: z.number().int().nonnegative(),
      totalsByStrategy: z.array(earnWalletStrategyTotalSchema),
      totalsByToken: z.array(earnWalletTokenTotalSchema),
    }),
  })
);
