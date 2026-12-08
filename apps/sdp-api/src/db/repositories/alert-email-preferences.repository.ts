import { ALERT_EMAIL_TOPICS, type AlertEmailTopic } from "@sdp/types/admin-alerts";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";

/**
 * A membership's muted alert email topics (`organization_members.muted_alert_topics`). A topic a
 * newer revision stored and this one does not know is dropped from what it reads, never the list.
 */
const mutedTopicsRowSchema = z.object({
  member_id: z.string(),
  muted_alert_topics: z
    .array(z.string())
    .transform((topics) => ALERT_EMAIL_TOPICS.filter((topic) => topics.includes(topic))),
});

export interface AlertEmailPreferences {
  memberId: string;
  mutedTopics: AlertEmailTopic[];
}

interface Membership {
  organizationId: string;
  userId: string;
}

function preferences(row: Record<string, unknown> | null): AlertEmailPreferences | null {
  if (!row) return null;
  const parsed = mutedTopicsRowSchema.parse(row);
  return { memberId: parsed.member_id, mutedTopics: parsed.muted_alert_topics };
}

/** The active membership's preferences, or null when it is not active. */
export async function findAlertEmailPreferences(
  db: DatabaseExecutor,
  membership: Membership
): Promise<AlertEmailPreferences | null> {
  return preferences(
    await db.queryOne<Record<string, unknown>>(
      `SELECT id AS member_id, muted_alert_topics FROM organization_members
        WHERE organization_id = ? AND user_id = ? AND status = 'active'`,
      [membership.organizationId, membership.userId]
    )
  );
}

/**
 * Replaces the active membership's muted topics, or returns null when it is not active. Topics a
 * newer revision stored and this one does not know are kept, so this revision never clears them.
 */
export async function setAlertEmailPreferences(
  db: DatabaseExecutor,
  membership: Membership,
  mutedTopics: readonly AlertEmailTopic[]
): Promise<AlertEmailPreferences | null> {
  return preferences(
    await db.queryOne<Record<string, unknown>>(
      `UPDATE organization_members
          SET muted_alert_topics = ARRAY(
                SELECT DISTINCT topic FROM unnest(
                  ?::text[] || ARRAY(SELECT kept FROM unnest(muted_alert_topics) AS kept
                                      WHERE kept <> ALL(?::text[]))
                ) AS topic ORDER BY topic)
        WHERE organization_id = ? AND user_id = ? AND status = 'active'
        RETURNING id AS member_id, muted_alert_topics`,
      [mutedTopics, ALERT_EMAIL_TOPICS, membership.organizationId, membership.userId]
    )
  );
}
