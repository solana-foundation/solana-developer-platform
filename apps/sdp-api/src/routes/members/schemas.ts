import { ALERT_EMAIL_TOPICS } from "@sdp/types/admin-alerts";
import { ORGANIZATION_ROLES } from "@sdp/types/roles";
import { z } from "zod";

export const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(ORGANIZATION_ROLES),
});

export const updateMemberRoleSchema = z.object({
  role: z.enum(ORGANIZATION_ROLES),
});

export const memberParamsSchema = z.object({
  memberId: z.string().min(1),
});

/** The alert email topics the caller turns off; every topic left out is sent. */
export const alertEmailPreferencesSchema = z.object({
  mutedTopics: z
    .array(z.enum(ALERT_EMAIL_TOPICS))
    .max(ALERT_EMAIL_TOPICS.length)
    .transform((topics) => ALERT_EMAIL_TOPICS.filter((topic) => topics.includes(topic))),
});
