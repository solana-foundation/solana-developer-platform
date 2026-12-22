import { z } from "zod";

const tokenAmount = z.object({ mint: z.string(), value: z.string() });
const source = z.union([
  z.object({ walletId: z.string() }),
  z.object({ ownerAddress: z.string() }),
]);

/** Public operation observations, never inferred balances or settled proceeds. */
export const coreOperationSchema = z.looseObject({
  id: z.string(),
  kind: z.enum(["earn.deposit", "earn.withdraw"]),
  status: z.enum([
    "prepared",
    "queued",
    "awaiting_signature",
    "submitted",
    "settling",
    "completed",
    "failed",
    "cancelled",
  ]),
  intent: z.discriminatedUnion("kind", [
    z.looseObject({
      kind: z.literal("earn.deposit"),
      strategyId: z.string(),
      source,
      amount: tokenAmount,
      feePayer: z.string().optional(),
    }),
    z.looseObject({
      kind: z.literal("earn.withdraw"),
      positionId: z.string(),
      // Mirrors SDP's withdrawal quantity: everything, shares, or a token amount.
      amount: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("all") }),
        z.object({ kind: z.literal("shares"), value: z.string() }),
        z.object({
          kind: z.literal("token"),
          mint: z.string(),
          value: z.string(),
        }),
        z.object({
          kind: z.literal("intermediate"),
          mint: z.string(),
          value: z.string(),
        }),
      ]),
      feePayer: z.string().optional(),
    }),
  ]),
  actionId: z.string(),
  version: z.number().int().positive(),
  nextAction: z
    .discriminatedUnion("type", [
      z.object({
        type: z.literal("sign_transaction"),
        transaction: z.string(),
        lastValidBlockHeight: z.string(),
        expiresAt: z.string().nullable(),
      }),
      z.object({ type: z.literal("submit") }),
      // Retired. Only a withdrawal prepared before SDP dropped it still holds it.
      z.object({ type: z.literal("select_option") }),
      z.object({ type: z.literal("refresh") }),
      z.object({
        type: z.literal("sign_in_provider"),
        provider: z.string(),
        providerTransactionId: z.string(),
        instructions: z.string(),
        handoffUrl: z.string().nullable(),
      }),
      z.object({ type: z.literal("wait"), reason: z.string() }),
    ])
    .nullable(),
  terms: z.object({
    inputAmount: tokenAmount.nullable().optional(),
    description: z.string().optional(),
    expiresAt: z.string().nullable(),
    estimate: tokenAmount.nullable(),
    minimum: tokenAmount.nullable(),
    fees: z.array(z.looseObject(tokenAmount.shape)).nullable(),
    options: z.array(
      z.looseObject({
        id: z.string(),
        label: z.string(),
        settlement: z.enum(["instant", "delayed"]),
        /** A queued withdrawal's terms: the solver's discount and fill window. */
        discountBps: z.number().optional(),
        fillWindowSeconds: z.number().optional(),
      })
    ),
    /** The option a prepared withdrawal takes; older API revisions leave it out. */
    selectedOptionId: z.string().optional(),
  }),
  resourceRef: z.object({ kind: z.string(), id: z.string() }).nullable(),
  result: z
    .looseObject({
      positionId: z.string(),
      signature: z.string().nullable(),
      strategyId: z.string().optional(),
      source: source.optional(),
      settledAmount: tokenAmount.nullable().optional(),
      settlementOutcome: z
        .enum(["delivered", "cancelled", "recovered"])
        .nullable()
        .optional(),
    })
    .nullable(),
  canCancel: z.boolean(),
  cancelRequestedAt: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type EarnOperation = z.infer<typeof coreOperationSchema>;

/**
 * The option a prepared withdrawal takes: the one `terms.selectedOptionId` names, else the only
 * option of one prepared before that field. A retired `select_option` takes none.
 */
export function preparedRoute(operation: EarnOperation) {
  if (operation.nextAction?.type === "select_option") return null;
  const { options, selectedOptionId } = operation.terms;
  if (selectedOptionId !== undefined)
    return options.find((option) => option.id === selectedOptionId) ?? null;
  const [only, ...others] = options;
  return only !== undefined && others.length === 0 ? only : null;
}

export type OperationStatus = EarnOperation["status"];

/**
 * Where a status sits: a preparation the customer has not confirmed, approved
 * work SDP is still finishing, or a final outcome. A queue request or chain
 * submission stays in flight until verified settlement.
 *
 * @param status - An operation status.
 * @returns Its phase.
 */
export function statusPhase(
  status: OperationStatus
): "preparation" | "in_flight" | "final" {
  switch (status) {
    case "prepared":
      return "preparation";
    case "queued":
    case "awaiting_signature":
    case "submitted":
    case "settling":
      return "in_flight";
    case "completed":
    case "failed":
    case "cancelled":
      return "final";
    default: {
      const unknownStatus: never = status;
      throw new Error(`Unknown operation status: ${unknownStatus}`);
    }
  }
}

/** Not final yet: a preparation or work in flight. */
export function isOperationActive(operation: EarnOperation): boolean {
  return statusPhase(operation.status) !== "final";
}

/** Whether a status is approved work SDP is still finishing. */
export function isInFlightStatus(status: OperationStatus): boolean {
  return statusPhase(status) === "in_flight";
}

/** Approved work SDP is still finishing. */
export function isOperationInFlight(operation: EarnOperation): boolean {
  return isInFlightStatus(operation.status);
}
