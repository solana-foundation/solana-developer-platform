import { OPERATION_KINDS, operationStatusFilterSchema } from "@sdp/types/operations";
import { z } from "zod";

/** Every lifecycle mutation names an exact prepared operation. */
export const operationIdParamsSchema = z.object({
  operationId: z.string().min(1).max(256),
});

/** Cancellation derives intent from the stored operation. */
export const emptyOperationBodySchema = z.strictObject({});

/** External history requires an explicit owner; omitted owner filters list custody operations. */
export const operationsListQuerySchema = z
  .object({
    cursor: z
      .string()
      .max(2048)
      .describe("The previous page's nextCursor, to read the next page.")
      .optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .describe("Operations per page. Defaults to 50.")
      .optional(),
    kind: z.enum(OPERATION_KINDS).describe("Only deposits or only withdrawals.").optional(),
    status: operationStatusFilterSchema
      .describe(
        "One exact status, active for every operation not yet final (including preparations), or movement for history without preparations."
      )
      .optional(),
    ownerAddress: z
      .string()
      .min(32)
      .max(44)
      .describe(
        "One owner address's operations, never a custody wallet's. Without it, the list holds only SDP custody wallet operations."
      )
      .optional(),
    walletId: z
      .string()
      .min(1)
      .max(256)
      .describe("One SDP custody wallet's operations. Can't be combined with ownerAddress.")
      .optional(),
    positionId: z
      .string()
      .min(1)
      .max(1024)
      .describe("Only this position's deposits and withdrawals.")
      .optional(),
    strategyId: z
      .string()
      .min(1)
      .max(256)
      .describe("Only deposits into this strategy and withdrawals from its positions.")
      .optional(),
    movementId: z
      .string()
      .min(1)
      .max(1024)
      .describe(
        "Only the operation behind this Earn movement, such as an Earn transaction's moduleId. A queued withdrawal's payout names the withdrawal that requested it."
      )
      .optional(),
    operationIds: z
      .string()
      .min(1)
      .max(25_699)
      .refine((value) => {
        const ids = value.split(",");
        return (
          ids.length <= 100 &&
          ids.every((id) => id.length > 0 && id.length <= 256 && !/\s/.test(id))
        );
      }, "Choose between 1 and 100 comma-separated operation IDs")
      .transform((value) => [...new Set(value.split(","))])
      .describe(
        "Read up to 100 known operations together. All source visibility and other filters still apply."
      )
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.walletId === undefined || value.ownerAddress === undefined,
    "Choose walletId or ownerAddress"
  );
