import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { z } from "zod";
import { applyEarnStrategyPause } from "@/db/repositories/earn.repository.postgres";
import { createSystemAuditService } from "@/services/audit.service";
import type { Env } from "@/types/env";

const runId = z.string().regex(/^[1-9]\d{0,19}$/);
const scope = z.union([z.enum(EARN_PROVIDERS), z.templateLiteral(["earn_strategy_", z.uuid()])]);
const target = { environment: z.enum(SDP_ENVIRONMENTS), scope };
const common = {
  ...target,
  operator: z.string().regex(/^github:[A-Za-z0-9-]{1,39}$/),
  reason: z.string().trim().min(4).max(200),
  runId,
};

/** The current pause's run id fences a resume that waited on approval. */
export const earnPauseCommandSchema = z.discriminatedUnion("operation", [
  z.strictObject({ ...common, operation: z.literal("pause") }),
  z.strictObject({ ...common, operation: z.literal("resume"), pauseRunId: runId }),
]);

export const earnPauseOutcomeSchema = z.strictObject({
  ...target,
  operation: z.enum(["pause", "resume"]),
  runId,
});

/** Commit the operator control and its global audit record together. */
export function changeEarnStrategyPause(env: Env, input: z.infer<typeof earnPauseCommandSchema>) {
  return createSystemAuditService(env).logSystemWithin(async (db) => {
    const { environment, scope, operation, runId } = input;
    const evaluatedRows = await applyEarnStrategyPause(db, {
      environment,
      scope,
      operation,
      pauseRunId: operation === "pause" ? runId : input.pauseRunId,
    });
    return {
      entry: {
        action: operation === "pause" ? "pause" : "unpause",
        resourceType: "earn_strategy_pause",
        resourceId: scope,
        requestId: runId,
        status: "success",
        metadata: { ...input, evaluatedRows },
      },
      result: { environment, scope, operation, runId },
    };
  });
}
