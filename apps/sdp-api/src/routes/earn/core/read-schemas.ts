import { z } from "zod";
import {
  earnVaultPositionsQuerySchema,
  earnWalletPositionsQuerySchema,
  listEarnStrategiesQuerySchema,
} from "@/routes/earn/schemas";

const apyFilter = z
  .string()
  .max(128)
  .regex(/^\d+(\.\d+)?$/);
const booleanFlag = z.enum(["true", "false"]).transform((value) => value === "true");
const optionalBoolean = booleanFlag.optional();

/**
 * Discovery filters narrow the reviewed deposit shelf. `includeCatalogueOnly`
 * widens the listing to every indexed strategy; it never widens deposit admission.
 */
export const earnDiscoveryQuerySchema = listEarnStrategiesQuerySchema
  .extend({
    id: z.string().min(1).max(128).optional(),
    provider: z.string().min(1).max(128).optional(),
    depositMint: z.string().min(1).max(64).optional(),
    minApy: apyFilter.optional(),
    maxApy: apyFilter.optional(),
    includeCatalogueOnly: booleanFlag
      .describe(
        "true also lists indexed strategies that take no new deposits, marked depositUnavailableReason catalogue_only, such as the strategy of a holding found with discover=true."
      )
      .optional(),
  })
  .strict()
  .refine(
    (query) =>
      query.minApy === undefined ||
      query.maxApy === undefined ||
      Number(query.minApy) <= Number(query.maxApy),
    {
      message: "minApy must not exceed maxApy",
      path: ["minApy"],
    }
  );

/** One optional owner filter; broad queries retain each ownership boundary. */
export const earnPositionsQuerySchema = z
  .object({
    walletId: z.string().min(1).max(128).optional(),
    ownerAddress: earnWalletPositionsQuerySchema.shape.ownerAddress.optional(),
    sourceType: z.enum(["wallet", "address"]).optional(),
    limit: earnVaultPositionsQuerySchema.shape.limit,
    before: earnWalletPositionsQuerySchema.shape.before,
    afterMovementIds: earnVaultPositionsQuerySchema.shape.afterMovementIds,
    includeSummary: optionalBoolean,
    includeOwnerAddresses: optionalBoolean,
    includePositions: optionalBoolean,
    discover: optionalBoolean,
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

/** A detail read accepts every durable or discovered position ID returned by the list. */
export const earnPositionParamsSchema = z.object({
  positionId: z.string().min(1).max(1024),
});

/** A position detail can request the same confirmation floor as the list. */
export const earnPositionQuerySchema = z
  .object({ afterMovementIds: earnVaultPositionsQuerySchema.shape.afterMovementIds })
  .strict();
