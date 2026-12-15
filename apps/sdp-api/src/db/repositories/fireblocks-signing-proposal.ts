import { isTerminalCustodyProposalPhase } from "@sdp/types/custody-proposals";
import { isMovementId, type MovementId } from "@sdp/types/movements";
import { normalizeStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import { proposalStateFromColumns } from "./custody-proposal-lifecycle";

export interface FireblocksProposalScope {
  organizationId: string;
  projectId: string;
}

export const signingBindingSchema = z.object({
  connectionId: z.string().min(1),
  accountFingerprint: z.string().min(1),
  vaultAccountId: z.string().min(1),
  sourceAddress: z.string().min(1),
  assetId: z.string().min(1),
  operation: z.enum(["RAW", "PROGRAM_CALL"]),
});
const signingRowBaseSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  custody_wallet_id: z.string(),
  kind: z.literal("sign_only"),
  payment_transfer_id: z.null(),
  binding: signingBindingSchema,
  signing_deadline: z.string(),
  request_id: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string().datetime(),
});

const signingRowSchema = z.discriminatedUnion("signing_origin", [
  signingRowBaseSchema.extend({
    signing_origin: z.literal("request"),
    movement: z.custom<MovementId>((value) => typeof value === "string" && isMovementId(value)),
  }),
  signingRowBaseSchema.extend({ signing_origin: z.literal("legacy"), movement: z.null() }),
]);

export function signingRow(value: Record<string, unknown>) {
  const row = signingRowSchema.parse(value);
  return {
    ...row,
    created_at: normalizeStoredTimestamp(row.created_at),
    state: proposalStateFromColumns(value),
  };
}
export type FireblocksSigningProposalRow = ReturnType<typeof signingRow>;

/** Provider text is a projection only; lifecycle decisions always use the stage. */
export function signingProposalStatus(row: FireblocksSigningProposalRow): string {
  if (row.state.providerStatus !== null) return row.state.providerStatus;
  return isTerminalCustodyProposalPhase(row.state.providerPhase) ? "FAILED" : "SUBMITTING";
}

export type SigningStopReason = "deadline_elapsed" | "operator_cancelled" | "request_ended";

/** The refusal message a stop records for its reason, shared by every stop path. */
export function signingStopMessage(reason: SigningStopReason): string {
  return reason === "deadline_elapsed"
    ? "The signing deadline elapsed"
    : "The signing request was cancelled";
}
