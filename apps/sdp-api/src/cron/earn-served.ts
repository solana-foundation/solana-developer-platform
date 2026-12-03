import { ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/organizations";
import { getDb } from "@/db/client";
import { isEarnEnabled } from "@/lib/feature-flags";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";

const STATUS_PLACEHOLDERS = ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE.map(() => "?").join(", ");

/**
 * Whether an organization that may authenticate is allowlisted for Earn's private preview: one
 * unindexed read, at most once per cron run, and only on a deployment where Earn is a preview.
 * Earn's crons register wherever `isEarnServed` holds and wrap their run in {@link whileEarnServed}.
 */
export async function anyOrganizationInEarnPreview(env: Env): Promise<boolean> {
  const row = await getDb(env)
    .prepare(
      `SELECT 1 AS allowlisted
         FROM organizations
        WHERE status IN (${STATUS_PLACEHOLDERS})
          -- A malformed settings row (migration 0055 left them in place) reads as no allowlist
          -- rather than aborting the query for every organization.
          AND CASE
                WHEN NULLIF(settings, '') IS NOT NULL AND pg_input_is_valid(settings, 'jsonb')
                  THEN (settings::jsonb -> 'previewModules') @> jsonb_build_array(?::text)
                ELSE false
              END
        LIMIT 1`
    )
    .bind(...ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE, "earn")
    .first<{ allowlisted: number }>();
  return row !== null;
}

/**
 * Wraps an Earn cron's run: in channel it always runs; in private preview it runs only while some
 * organization is allowlisted, and otherwise skips without calling a provider.
 */
export function whileEarnServed<A extends unknown[]>(
  name: string,
  run: (env: Env, ...args: A) => Promise<void>
): (env: Env, ...args: A) => Promise<void> {
  return async (env, ...args) => {
    if (isEarnEnabled(env) || (await anyOrganizationInEarnPreview(env))) {
      await run(env, ...args);
      return;
    }
    logEvent("info", { event: "sdp_api_earn_cron_skipped_no_preview", cron: name });
  };
}
