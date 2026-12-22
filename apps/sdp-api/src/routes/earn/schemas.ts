import { EARN_APY_TYPES, EARN_LIQUIDITY_TERMS, EARN_STRATEGY_SOURCE_KINDS } from "@sdp/types/earn";
import { isAddress } from "@solana/addresses";
import { z } from "zod";

const earnPageQueryShape = {
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};

export const listEarnStrategiesQuerySchema = z.object({
  ...earnPageQueryShape,
  sourceKind: z.enum(EARN_STRATEGY_SOURCE_KINDS).optional(),
  apyType: z.enum(EARN_APY_TYPES).optional(),
  liquidityTerm: z.enum(EARN_LIQUIDITY_TERMS).optional(),
});

/** Read filters accept any Solana address, including program-derived addresses. */
export const solanaAddressFilterSchema = z
  .string()
  .trim()
  .refine(isAddress, {
    message: "Use a base58 Solana address",
    params: { reason: "invalid_address" },
  })
  .meta({ minLength: 32, maxLength: 44, pattern: "^[1-9A-HJ-NP-Za-km-z]+$" });

export const earnWalletPositionsQuerySchema = z
  .object({
    ownerAddress: solanaAddressFilterSchema,
    limit: z.coerce.number().int().min(1).max(100).default(20),
    before: z.string().min(1).optional(),
  })
  .strict();

export const earnVaultPositionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.string().min(1).optional(),
  afterMovementIds: z
    .string()
    .max(12_899)
    .regex(
      /^[A-Za-z0-9_-]{1,128}(,[A-Za-z0-9_-]{1,128}){0,99}$/,
      "Use up to 100 comma-separated movement IDs"
    )
    .optional(),
});
