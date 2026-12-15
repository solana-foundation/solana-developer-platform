import { getDb } from "@/db/client";
import { earnOrganizationIdsSql } from "@/db/repositories/earn-organizations";
import { isEarnEnabled } from "@/lib/feature-flags";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";

/** Skip preview jobs when no eligible organization has opted in. */
export async function anyOrganizationInEarnPreview(env: Env): Promise<boolean> {
  const row = await getDb(env).queryOne(`${earnOrganizationIdsSql(true)} LIMIT 1`);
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
