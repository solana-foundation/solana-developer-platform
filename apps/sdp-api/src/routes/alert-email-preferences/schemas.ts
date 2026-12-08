import { ALERT_EMAIL_TOPICS } from "@sdp/types/admin-alerts";
import { z } from "zod";

/** The alert email topics the caller turns off; every topic left out is sent. */
export const alertEmailPreferencesSchema = z.object({
  mutedTopics: z
    .array(z.enum(ALERT_EMAIL_TOPICS))
    .max(ALERT_EMAIL_TOPICS.length)
    .transform((topics) => ALERT_EMAIL_TOPICS.filter((topic) => topics.includes(topic))),
});
