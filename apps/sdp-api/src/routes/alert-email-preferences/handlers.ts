import type { Context } from "hono";
import { getDb } from "@/db/client";
import {
  findAlertEmailPreferences,
  setAlertEmailPreferences as storeAlertEmailPreferences,
} from "@/db/repositories/alert-email-preferences.repository";
import { unauthorized } from "@/lib/errors";
import { success } from "@/lib/response";
import { requireHumanActor } from "@/middleware/human-session";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { AuditService } from "@/services/audit.service";
import type { Env } from "@/types/env";
import type { alertEmailPreferencesSchema } from "./schemas";

type AppContext = Context<{ Bindings: Env }>;

function membership(c: AppContext) {
  const clerk = requireHumanActor(c);
  return { organizationId: clerk.organizationId, userId: clerk.userId };
}

/** The caller's alert email preferences in their organization. */
export const getAlertEmailPreferences = async (c: AppContext) => {
  const found = await findAlertEmailPreferences(getDb(c.env), membership(c));
  if (!found) throw unauthorized("Organization membership is inactive");
  return success(c, { mutedTopics: found.mutedTopics });
};

/**
 * Replaces the caller's muted alert email topics, and records the change. It raises no alert: it
 * changes only what the caller is sent.
 */
export const setAlertEmailPreferences = async (
  c: ValidatedBodyContext<typeof alertEmailPreferencesSchema>
) => {
  const caller = membership(c);
  const { mutedTopics } = c.req.valid("json");
  const saved = await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const stored = await storeAlertEmailPreferences(tx, caller, mutedTopics);
    if (!stored) throw unauthorized("Organization membership is inactive");
    return {
      entry: {
        action: "update",
        resourceType: "alert_email_preferences",
        resourceId: stored.memberId,
        metadata: { mutedTopics: stored.mutedTopics },
        organizationId: caller.organizationId,
        userId: caller.userId,
      },
      result: stored.mutedTopics,
    };
  });
  return success(c, { mutedTopics: saved });
};
