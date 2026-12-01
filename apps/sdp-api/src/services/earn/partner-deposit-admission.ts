import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { isDecimalString } from "@sdp/solana/amount";
import type { OperationIntent } from "@sdp/types/operations";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { AppError, serviceUnavailable } from "@/lib/errors";
import type { MoneyPrincipal } from "@/lib/money-principal";
import { describeError, logEvent } from "@/runtime/money-path-events";
import {
  type EarnPartnerDepositLimit,
  resolveEarnPartnerDepositLimit,
} from "./partner-deposit-limits";

interface DepositAdmission extends OperationScope {
  apiKeyId: string;
  mint: string;
  amount: string;
  limit: EarnPartnerDepositLimit;
}

type AdmissionStage = "preparation" | "durable_admission";

const projectedVolume = z.object({ projected: z.string().refine(isDecimalString) });

export function partnerDepositAdmission(
  scope: OperationScope,
  principal: MoneyPrincipal | null,
  intent: OperationIntent
): DepositAdmission | null {
  if (
    principal?.kind !== "api_key" ||
    intent.kind !== "earn.deposit" ||
    !("ownerAddress" in intent.source)
  ) {
    return null;
  }
  const { apiKeyId } = principal;
  const { mint, value } = intent.amount;
  const limit = resolveEarnPartnerDepositLimit(apiKeyId, mint);
  if (limit === null) return null;
  const { organizationId, projectId, environment } = scope;
  return { organizationId, projectId, environment, apiKeyId, mint, amount: value, limit };
}

/** Serialize configured writers in a separate statement so the sum sees the prior commit. */
export async function lockPartnerDepositAdmission(
  tx: DatabaseExecutor,
  { organizationId, projectId, environment, apiKeyId, mint }: DepositAdmission
): Promise<void> {
  await tx.queryOne(
    "SELECT pg_advisory_xact_lock(hashtext('sdp:earn-partner-deposit'), hashtext(?::text))",
    [JSON.stringify([organizationId, projectId, environment, apiKeyId, mint])]
  );
}

function logScope(admission: DepositAdmission, stage: AdmissionStage) {
  return {
    stage,
    mode: admission.limit.mode,
    organization_id: admission.organizationId,
    project_id: admission.projectId,
    environment: admission.environment,
    api_key_id: admission.apiKeyId,
    input_mint: admission.mint,
    window_seconds: admission.limit.windowSeconds,
  };
}

/** Each retained, caller-signable preparation counts even if its status later changes. */
export async function evaluatePartnerDepositAdmission(
  db: DatabaseExecutor,
  admission: DepositAdmission,
  stage: AdmissionStage,
  insertedId: string | null
) {
  const { organizationId, projectId, environment, apiKeyId, mint, amount, limit } = admission;
  let projected: string;
  try {
    const row = await db.queryOne(
      `SELECT (COALESCE(SUM((intent #>> '{amount,value}')::numeric), 0) + ?::numeric)::text
         AS projected
       FROM operations
       WHERE organization_id = ? AND project_id = ? AND environment = ?
         AND kind = 'earn.deposit'
         AND principal ->> 'kind' = 'api_key' AND principal ->> 'apiKeyId' = ?
         AND source ->> 'ownerAddress' IS NOT NULL AND intent #>> '{amount,mint}' = ?
         AND created_at > to_char(
           timezone('UTC', statement_timestamp() - make_interval(secs => ?::double precision)),
           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
         )
         AND id IS DISTINCT FROM ?`,
      [
        amount,
        organizationId,
        projectId,
        environment,
        apiKeyId,
        mint,
        limit.windowSeconds,
        insertedId,
      ]
    );
    projected = projectedVolume.parse(row).projected;
  } catch (error) {
    logEvent("error", {
      event: "sdp_api_earn_partner_deposit_limit_unavailable",
      ...logScope(admission, stage),
      ...describeError(error),
    });
    throw serviceUnavailable("Earn deposit allowance is temporarily unavailable");
  }
  const wouldBlock = compareDecimalAmounts(projected, limit.hardLimit) > 0;
  const softLimitReached =
    limit.softLimit !== undefined && compareDecimalAmounts(projected, limit.softLimit) >= 0;
  return {
    projected,
    wouldBlock,
    softLimitReached,
    blocked: wouldBlock && limit.mode === "enforce",
  };
}

export function assertPartnerDepositAdmission(
  admission: DepositAdmission,
  stage: AdmissionStage,
  decision: Awaited<ReturnType<typeof evaluatePartnerDepositAdmission>>
): void {
  logEvent(decision.wouldBlock || decision.softLimitReached ? "warn" : "info", {
    event: "sdp_api_earn_partner_deposit_limit_evaluated",
    ...logScope(admission, stage),
    projected_amount: decision.projected,
    soft_limit_reached: decision.softLimitReached,
    would_block: decision.wouldBlock,
    blocked: decision.blocked,
  });
  if (decision.blocked) throw new AppError("PARTNER_DEPOSIT_LIMIT");
}
