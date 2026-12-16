import { ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/organizations";
import { sqlLiteralList } from "@/db/postgres-utils";

// Migration 0055 left malformed settings in place. Treat those as no allowlist.
const IN_EARN_PREVIEW = `CASE
  WHEN NULLIF(settings, '') IS NOT NULL AND pg_input_is_valid(settings, 'jsonb')
    THEN (settings::jsonb -> 'previewModules') @> '["earn"]'::jsonb
  ELSE false
END`;

/** The deployment-wide cron guard and per-project claims must agree. */
export function earnOrganizationIdsSql(previewOnly: boolean) {
  return `SELECT id FROM organizations
           WHERE status IN (${sqlLiteralList(ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE)})
             ${previewOnly ? `AND ${IN_EARN_PREVIEW}` : ""}`;
}
