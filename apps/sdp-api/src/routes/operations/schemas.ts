import { OPERATION_KINDS, operationStatusFilterSchema } from "@sdp/types/operations";
import { ACTIVITY_SCOPES } from "@sdp/types/unified-transactions";
import { z } from "zod";
import { solanaAddressFilterSchema } from "@/routes/earn/schemas";

/** Every lifecycle mutation names an exact prepared operation. */
export const operationIdParamsSchema = z.object({
  operationId: z.string().min(1).max(256, "Use an operation ID of at most 256 characters"),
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
        "Choose an exact status, `active` for unfinished operations including preparations, or `movement` to exclude preparations."
      )
      .optional(),
    ownerAddress: solanaAddressFilterSchema
      .describe(
        "One owner's base58 Solana address. Reads also accept program-derived addresses. Omit to list custody wallet operations."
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
        "Up to 100 comma-separated IDs. Use `limit=100` or follow `nextCursor`. Wallet access and other filters still apply."
      )
      .optional(),
  })
  .strict()
  .refine((value) => value.walletId === undefined || value.ownerAddress === undefined, {
    path: ["walletId"],
    message: "Choose walletId or ownerAddress",
  });

/** Project-wide owner enumeration is confined to dashboard sessions. */
export const dashboardOperationsListQuerySchema = operationsListQuerySchema
  .safeExtend({
    includeLegacy: z.literal("true").optional(),
    scope: z
      .enum(ACTIVITY_SCOPES)
      .optional()
      .describe("Dashboard only. Organization (default), customer or combined operation history."),
  })
  .refine(
    (q) =>
      !(q.scope === "customers" && q.walletId) && !(q.scope === "organization" && q.ownerAddress),
    "Scope must match the selected source"
  )
  .refine(
    (q) =>
      !q.includeLegacy ||
      (q.ownerAddress !== undefined &&
        Object.keys(q).every((k) =>
          ["ownerAddress", "includeLegacy", "limit", "cursor"].includes(k)
        )),
    "Legacy history requires only an owner address and pagination"
  );
