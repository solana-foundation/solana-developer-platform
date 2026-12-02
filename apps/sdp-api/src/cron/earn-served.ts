import { getDb } from "@/db/client";
import { isEarnEnabled } from "@/lib/feature-flags";
import { isModuleInPrivatePreviewOn } from "@/lib/private-preview";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";

/**
 * Earn's background reads (catalogue, metrics, compositions) register wherever the deployment
 * serves Earn to anyone: its release channel runs it, or it is a private preview there (ADR
 * 0005). On a preview deployment each run first asks whether any active organization is
 * allowlisted, so no Earn provider is called until one is.
 */
export function isEarnServed(env: Pick<Env, "SDP_RELEASE_CHANNEL">): boolean {
  return isEarnEnabled(env) || isModuleInPrivatePreviewOn(env, "earn");
}

/**
 * Whether an active organization is allowlisted for Earn's private preview: one unindexed
 * read, at most once per cron run, and only on a deployment where Earn is a preview.
 */
export async function anyOrganizationInEarnPreview(env: Env): Promise<boolean> {
  const row = await getDb(env)
    .prepare(
      `SELECT 1 AS allowlisted
         FROM organizations
        WHERE status = 'active'
          AND NULLIF(settings, '') IS NOT NULL
          AND (settings::jsonb -> 'previewModules') @> jsonb_build_array(?::text)
        LIMIT 1`
    )
    .bind("earn")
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
