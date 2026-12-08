import { ALERT_EMAIL_TOPICS } from "@sdp/types/admin-alerts";
import { z } from "zod";
import { dashboardFetch } from "@/lib/dashboard-fetch";

/**
 * The caller's own alert email preferences: the topics they turned off. Topics this dashboard does
 * not know (from a newer API) are dropped, so they are neither shown nor sent back.
 */
export const alertEmailPreferencesSchema = z
  .object({ mutedTopics: z.array(z.string()) })
  .transform(({ mutedTopics }) =>
    ALERT_EMAIL_TOPICS.filter((topic) => mutedTopics.includes(topic))
  );

const saveResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.array(z.enum(ALERT_EMAIL_TOPICS)) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/**
 * Replaces the topics the caller turned off; the saved list is the API's. A PUT of the whole list
 * repeats safely, so it takes no Idempotency-Key.
 */
export async function saveAlertEmailPreferences(
  mutedTopics: readonly string[]
): Promise<z.output<typeof saveResultSchema>> {
  const result = await dashboardFetch<unknown>("/api/dashboard/members/me/alert-emails", {
    method: "PUT",
    body: { mutedTopics },
  });
  if (!result.ok) return { ok: false, error: result.error };
  const answer = z.object({ data: alertEmailPreferencesSchema }).safeParse(result.data);
  return answer.success
    ? { ok: true, value: answer.data.data }
    : { ok: false, error: z.prettifyError(answer.error) };
}
