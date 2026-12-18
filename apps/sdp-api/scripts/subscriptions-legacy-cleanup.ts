import {
  PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES,
  type PaymentSubscriptionStatus,
} from "@sdp/types/payments";
import { z } from "zod";
import { closeDatabasePools, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { getProcessEnv } from "@/lib/runtime-env";

/**
 * One-off cleanup for direct subscriptions made before PRO-2493 (beta and stage test data).
 *
 * Before PRO-2493 a direct plan became `active` because the request said so, without SDP creating
 * it on chain, and its subscriptions could never authorize or collect. The new code never collects
 * from such a plan (it has no collector wallet), but its rows still read as active. This script:
 *
 * - archives every direct plan that is `active` with no `activated_at` (SDP never read it back);
 * - cancels every subscription on those plans that is not already `canceled` or `expired`.
 *
 * Plans and subscriptions a recurring payment uses are never touched. It prints what it would
 * change and changes nothing unless `--apply` is passed.
 *
 *   pnpm -C apps/sdp-api exec tsx scripts/subscriptions-legacy-cleanup.ts [--apply]
 */

const argsSchema = z.object({ apply: z.boolean() });

const LEGACY_PLANS = `
  plan.status = 'active' AND plan.activated_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM payment_recurring_payments owner WHERE owner.plan_id = plan.id)`;

async function main(): Promise<void> {
  const extra = process.argv.slice(2).filter((arg) => arg !== "--apply");
  if (extra.length > 0) throw new Error(`Unknown arguments: ${extra.join(" ")}`);
  const args = argsSchema.parse({ apply: process.argv.includes("--apply") });
  const db = getDb(getProcessEnv());

  await runWithSystemDatabaseIdentity("script:subscriptions-legacy-cleanup", async () => {
    const plans = await db.queryMany<{ id: string; organization_id: string; project_id: string }>(
      `SELECT plan.id, plan.organization_id, plan.project_id
         FROM payment_subscription_plans plan
        WHERE ${LEGACY_PLANS}
        ORDER BY sdp_try_parse_timestamp(plan.created_at), plan.id`
    );
    const subscriptions = await db.queryMany<{
      id: string;
      plan_id: string;
      status: PaymentSubscriptionStatus;
    }>(
      `SELECT s.id, s.plan_id, s.status
         FROM payment_subscriptions s
         JOIN payment_subscription_plans plan ON plan.id = s.plan_id
        WHERE ${LEGACY_PLANS}
          AND s.status <> ALL(?::text[])
          AND NOT EXISTS (SELECT 1 FROM payment_recurring_payments owner
                           WHERE owner.subscription_id = s.id)
        ORDER BY sdp_try_parse_timestamp(s.created_at), s.id`,
      [[...PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES]]
    );
    console.log(
      JSON.stringify({ mode: args.apply ? "apply" : "dry-run", plans, subscriptions }, null, 2)
    );
    if (!args.apply) return;

    await db.transaction(async (tx) => {
      const now = new Date().toISOString();
      // Subscriptions first: the plan guard still matches them while their plan is active.
      await tx.execute(
        `UPDATE payment_subscriptions s
            SET status = 'canceled', canceled_at = ?, next_collection_due_at = NULL, updated_at = ?
           FROM payment_subscription_plans plan
          WHERE plan.id = s.plan_id AND ${LEGACY_PLANS}
            AND s.status <> ALL(?::text[])
            AND NOT EXISTS (SELECT 1 FROM payment_recurring_payments owner
                             WHERE owner.subscription_id = s.id)`,
        [now, now, [...PAYMENT_SUBSCRIPTION_TERMINAL_STATUSES]]
      );
      await tx.execute(
        `UPDATE payment_subscription_plans plan
            SET status = 'archived', updated_at = ?
          WHERE ${LEGACY_PLANS}`,
        [now]
      );
    });
    console.log(
      `Archived ${plans.length} plans and canceled ${subscriptions.length} subscriptions.`
    );
  });
}

try {
  await main();
} finally {
  await closeDatabasePools();
}
