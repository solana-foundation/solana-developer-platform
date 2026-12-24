import { EARN_SWAP_SOURCE_TOKEN_SYMBOLS } from "@sdp/types/earn";
import { LEGACY_MAINNET_CLUSTER, SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/addresses";
import { z } from "zod";
import { withOpenApi } from "@/openapi/schemas/base";
import { EARN_OWNER_ADDRESS_EXAMPLE } from "@/openapi/schemas/earn-examples";
import {
  earnVaultPositionsQuerySchema,
  earnWalletPositionsQuerySchema,
  listEarnStrategiesQuerySchema,
  solanaAddressFilterSchema,
} from "@/routes/earn/schemas";

const apyFilter = z
  .string()
  .max(128)
  .regex(/^\d+(\.\d+)?$/, "Use a nonnegative decimal such as 0.05");
const booleanFlag = z.enum(["true", "false"]).transform((value) => value === "true");

const AFTER_MOVEMENT_IDS =
  "Up to 100 comma-separated earn.movement ids, each an operation's resourceRef.id. Balances are read at or after the slot where they confirmed, and balanceReadContext reports it. An unconfirmed or failed one returns 503.";

/**
 * Discovery filters narrow the reviewed deposit shelf of the project's own
 * cluster. `includeCatalogueOnly` widens the listing to every indexed strategy;
 * it never widens deposit admission.
 */
const earnDiscoveryQueryObject = listEarnStrategiesQuerySchema
  .extend({
    page: listEarnStrategiesQuerySchema.shape.page.describe("Page number, from 1."),
    pageSize: listEarnStrategiesQuerySchema.shape.pageSize.describe("Strategies per page."),
    sourceKind: listEarnStrategiesQuerySchema.shape.sourceKind.describe(
      "Only strategies of this source kind."
    ),
    apyType: listEarnStrategiesQuerySchema.shape.apyType.describe(
      "Only strategies with this rate type."
    ),
    liquidityTerm: listEarnStrategiesQuerySchema.shape.liquidityTerm.describe(
      "Only instant strategies, or only delayed ones, whose exits queue or whose shares are locked."
    ),
    id: z.string().min(1).max(128).describe("Only the strategy with this id.").optional(),
    provider: z
      .string()
      .min(1)
      .max(128)
      .describe("Only strategies from this provider, such as kamino.")
      .optional(),
    depositMint: solanaAddressFilterSchema
      .describe(
        "Only strategies that take this token mint directly. Use its base58 Solana address."
      )
      .optional(),
    minApy: apyFilter
      .describe(
        "Only strategies whose rate.value is at least this decimal fraction (0.05 is 5%). A null rate never matches."
      )
      .optional(),
    maxApy: apyFilter
      .describe(
        "Only strategies whose rate.value is at most this decimal fraction. A null rate never matches."
      )
      .optional(),
    includeCatalogueOnly: booleanFlag
      .describe(
        "true also lists active strategies closed to new deposits, marked `catalogue_only` in `capabilities.depositUnavailableReason`. Use it to find the strategy of a holding found with `discover=true`."
      )
      .optional(),
  })
  .strict();

function minApyWithinMaxApy(query: { minApy?: string; maxApy?: string }): boolean {
  return (
    query.minApy === undefined ||
    query.maxApy === undefined ||
    Number(query.minApy) <= Number(query.maxApy)
  );
}

const MIN_APY_ABOVE_MAX_APY = { message: "minApy must not exceed maxApy", path: ["minApy"] };

/** An API key's discovery query: its project's shelf, never another cluster's. */
export const earnDiscoveryQuerySchema = earnDiscoveryQueryObject.refine(
  minApyWithinMaxApy,
  MIN_APY_ABOVE_MAX_APY
);

/**
 * A dashboard session may also name a cluster. Earn's Strategies tab is the
 * one caller: a sandbox project shows the mainnet shelf beside its own as a
 * preview, and those rows arrive `fundable: false`.
 */
export const earnDashboardDiscoveryQuerySchema = earnDiscoveryQueryObject
  .extend({
    // The legacy `mainnet-beta` reads as `mainnet` for one release, while a dashboard built
    // before the rename still sends it. It is left out of the documented values.
    cluster: z
      .preprocess(
        (value) => (value === LEGACY_MAINNET_CLUSTER ? "mainnet" : value),
        z.enum(SOLANA_CLUSTERS)
      )
      .describe(
        "Dashboard sessions only. Reads this cluster's curated shelf instead of the project's own."
      )
      .optional(),
  })
  .strict()
  .refine(minApyWithinMaxApy, MIN_APY_ABOVE_MAX_APY);

/** One optional owner filter; broad queries retain each ownership boundary. */
export const earnPositionsQuerySchema = z
  .object({
    walletId: z
      .string()
      .min(1)
      .max(128)
      .describe("One SDP custody wallet's positions. Can't be combined with ownerAddress.")
      .optional(),
    ownerAddress: withOpenApi(
      earnWalletPositionsQuerySchema.shape.ownerAddress
        .describe(
          "One owner's positions, never a custody wallet's. Use a base58 Solana address, including a program-derived address. Can't be combined with walletId."
        )
        .optional(),
      { param: { example: EARN_OWNER_ADDRESS_EXAMPLE } }
    ),
    sourceType: z
      .enum(["wallet", "address"])
      .describe(
        "Without `walletId` or `ownerAddress`, `wallet` lists only custody wallet positions and `address` only owner-address ones. With either, it must match."
      )
      .optional(),
    limit: earnVaultPositionsQuerySchema.shape.limit.describe("Positions per page."),
    before: earnWalletPositionsQuerySchema.shape.before.describe(
      "The previous page's nextCursor, to read the next page."
    ),
    afterMovementIds:
      earnVaultPositionsQuerySchema.shape.afterMovementIds.describe(AFTER_MOVEMENT_IDS),
    includeSummary: booleanFlag
      .describe(
        "true adds summary, which totals every position the filter selects, across all pages, by strategy and by token."
      )
      .optional(),
    includeOwnerAddresses: booleanFlag
      .describe(
        "With includeSummary=true, true lists the owner addresses behind each summary.totalsByStrategy entry."
      )
      .optional(),
    includePositions: booleanFlag
      .describe(
        "With includeOwnerAddresses=true, true adds each position to its summary.totalsByStrategy entry."
      )
      .optional(),
    discover: booleanFlag
      .describe(
        "With walletId or ownerAddress, true also lists the wallet's holdings in integrated strategies that SDP doesn't track."
      )
      .optional(),
  })
  .strict()
  .superRefine((query, ctx) => {
    if (query.discover && !query.walletId && !query.ownerAddress) {
      ctx.addIssue({
        code: "custom",
        path: ["discover"],
        message: "Position discovery requires walletId or ownerAddress",
      });
    }
    if (query.walletId && query.ownerAddress) {
      ctx.addIssue({
        code: "custom",
        path: ["walletId"],
        message: "Choose walletId or ownerAddress",
      });
    }
    if (
      (query.walletId && query.sourceType === "address") ||
      (query.ownerAddress && query.sourceType === "wallet")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceType"],
        message: "sourceType must match the selected source",
      });
    }
    if ((query.includeOwnerAddresses || query.includePositions) && !query.includeSummary) {
      ctx.addIssue({
        code: "custom",
        path: ["includeSummary"],
        message: "Summary options require includeSummary=true",
      });
    }
    if (query.includePositions && !query.includeOwnerAddresses) {
      ctx.addIssue({
        code: "custom",
        path: ["includePositions"],
        message: "includePositions requires includeOwnerAddresses=true",
      });
    }
  });

/** Only the Customers summary may opt in to balances without a tracked position. */
export const earnDashboardPositionsQuerySchema = earnPositionsQuerySchema
  .safeExtend({
    includePayoutSuggestions: booleanFlag
      .describe(
        "Dashboard sessions only. true adds each position's suggestedPayoutMint, as a position detail read returns it."
      )
      .optional(),
    includeCustomerRoutes: booleanFlag
      .describe(
        "Dashboard sessions only. Limits tracked positions to routes where this project prepared a deposit for the owner. The summary also includes the full live balance on watched routes, including deposits made outside SDP. With includeOwnerAddresses, customerHistory includes settled positions after exit."
      )
      .optional(),
  })
  .refine(
    (q) =>
      !q.includeCustomerRoutes ||
      (q.sourceType === "address" && q.includeSummary && !q.ownerAddress && !q.afterMovementIds),
    {
      path: ["includeCustomerRoutes"],
      message: "Customer routes require a project-wide address summary",
    }
  );

/** A detail read accepts every durable or discovered position ID returned by the list. */
export const earnPositionParamsSchema = z.object({
  positionId: z.string().min(1).max(1024, "Use a position ID of at most 1024 characters"),
});

/** A position detail can request the same confirmation floor as the list. */
export const earnPositionQuerySchema = z
  .object({
    afterMovementIds: earnVaultPositionsQuerySchema.shape.afterMovementIds.describe(
      `${AFTER_MOVEMENT_IDS} Another position's movement returns 404.`
    ),
  })
  .strict();

/** The dashboard's deposit-eligibility preflight: custody wallets only, resolved within the caller's project. */
export const earnDepositEligibilityQuerySchema = z.strictObject({
  strategyId: z.string().min(1).max(128),
  walletId: z.string().min(1).max(128, "Use a wallet ID of at most 128 characters"),
  swapMints: z
    .string()
    .max(45 * EARN_SWAP_SOURCE_TOKEN_SYMBOLS.length)
    .refine((value) => value.split(",").every((mint) => isAddress(mint)))
    .describe("Comma-separated funding mints to check for swap routes. Dashboard sessions only.")
    .optional(),
});
