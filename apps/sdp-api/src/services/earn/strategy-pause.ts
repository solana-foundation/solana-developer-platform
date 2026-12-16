import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { z } from "zod";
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
    // A concurrent first catalogue insert must either see this hold in its
    // trigger or finish before our update. Discovery and admission can read.
    await db.execute("LOCK TABLE earn_strategies IN SHARE ROW EXCLUSIVE MODE");
    if (operation === "pause") {
      if (scope.startsWith("earn_strategy_")) {
        const strategy = await db.queryOne(
          "SELECT id FROM earn_strategies WHERE id = ? AND environment = ?",
          [scope, environment]
        );
        if (!strategy) throw new Error("Strategy not found in the selected environment");
      }
      await db.execute(
        `INSERT INTO earn_strategy_pauses (environment, scope, pause_run_id)
         VALUES (?, ?, ?)
         ON CONFLICT (environment, scope) DO UPDATE SET pause_run_id = EXCLUDED.pause_run_id`,
        [environment, scope, runId]
      );
    } else {
      const released = await db.queryOne(
        `DELETE FROM earn_strategy_pauses WHERE environment = ? AND scope = ? AND pause_run_id = ?
         RETURNING scope`,
        [environment, scope, input.pauseRunId]
      );
      if (!released) throw new Error("The referenced pause is no longer current for this scope");
    }
    // Re-evaluate the remaining holds. A manual pause or delist belongs to
    // its original owner, including a delist received during this pause.
    const evaluatedRows = await db.execute(
      `UPDATE earn_strategies SET status = 'active', updated_at = sdp_iso_now()
       WHERE environment = ? AND ? IN (id, provider)
         AND ${operation === "pause" ? "status = 'active'" : "workflow_paused"}`,
      [environment, scope]
    );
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
