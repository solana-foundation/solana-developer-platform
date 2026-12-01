import { compareDecimalAmounts } from "@sdp/payments/decimal";
import type { OperationIntent } from "@sdp/types/operations";
import type {
  OperationScope,
  PartnerDepositVolumeInput,
} from "@/db/repositories/operations.repository";
import { serviceUnavailable } from "@/lib/errors";
import type { MoneyPrincipal } from "@/lib/money-principal";
import {
  describeError,
  EARN_VOLUME_CAP_EVALUATED_EVENT,
  logEvent,
} from "@/runtime/money-path-events";
import {
  type EarnPartnerDepositLimit,
  resolveEarnPartnerDepositLimit,
} from "./partner-deposit-limits";

/** The requested amount and limit for one project's caller-signed deposits. */
export interface PartnerDepositAdmission extends OperationScope {
  mint: string;
  amount: string;
  limit: EarnPartnerDepositLimit;
}

type AdmissionStage = "preparation" | "durable_admission";

/** Only owner-address deposits prepared by an API key use the partner cap. */
export function partnerDepositAdmission(
  scope: OperationScope,
  principal: MoneyPrincipal | null,
  intent: OperationIntent
): PartnerDepositAdmission | null {
  if (
    principal?.kind !== "api_key" ||
    intent.kind !== "earn.deposit" ||
    !("ownerAddress" in intent.source)
  ) {
    return null;
  }
  const { organizationId, projectId, environment } = scope;
  const { mint, value } = intent.amount;
  const limit = resolveEarnPartnerDepositLimit(projectId, mint);
  return limit === null
    ? null
    : { organizationId, projectId, environment, mint, amount: value, limit };
}

/** Evaluate and log a cap using the projected amount read by the repository. */
export async function evaluatePartnerDepositAdmission(
  admission: PartnerDepositAdmission,
  stage: AdmissionStage,
  readProjected: (input: PartnerDepositVolumeInput) => Promise<string>
): Promise<boolean> {
  const { organizationId, projectId, environment, mint, limit } = admission;
  const fields = {
    event: EARN_VOLUME_CAP_EVALUATED_EVENT,
    cap: "partner_deposit",
    stage,
    mode: limit.mode,
    enforced: limit.mode === "enforce",
    organization_id: organizationId,
    project_id: projectId,
    environment,
    input_mint: mint,
    window_seconds: limit.windowSeconds,
  };
  let projected: string;
  try {
    projected = await readProjected({ ...admission, windowSeconds: limit.windowSeconds });
  } catch (error) {
    logEvent("error", { ...fields, ...describeError(error) });
    if (!fields.enforced) return false;
    throw serviceUnavailable("Earn deposit allowance is temporarily unavailable");
  }
  const wouldBlock = compareDecimalAmounts(projected, limit.hardLimit) > 0;
  const softLimitReached =
    limit.softLimit !== undefined && compareDecimalAmounts(projected, limit.softLimit) >= 0;
  const blocked = wouldBlock && fields.enforced;
  logEvent(wouldBlock || softLimitReached ? "warn" : "info", {
    ...fields,
    projected_amount: projected,
    soft_limit_reached: softLimitReached,
    would_block: wouldBlock,
    blocked,
  });
  return blocked;
}
