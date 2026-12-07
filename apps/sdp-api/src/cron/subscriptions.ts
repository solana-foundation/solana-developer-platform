import { isSubscriptionsServed } from "@/lib/private-preview";
import { collectDueDirectSubscriptions } from "@/services/jobs/collect-direct-subscriptions";
import { reconcileSubscriptions } from "@/services/jobs/reconcile-subscriptions";
import type { Env } from "@/types/env";
import { alwaysEnabled, defineCron } from "./define-cron";

async function reconcileNow(env: Env): Promise<void> {
  await reconcileSubscriptions(env);
}

/**
 * Direct subscriptions (PRO-2493): finishes submitted subscriber transactions and reads
 * delegations for cancels, resumes and ends made outside SDP. It finishes work already started
 * and signs nothing, so it is always on, like every `finishes` cron.
 */
export const subscriptionsReconcileCron = defineCron({
  name: "reconcile-subscriptions",
  schedule: "*/2 * * * *",
  scope: "cluster",
  effect: "finishes",
  enabled: alwaysEnabled,
  run: reconcileNow,
});

async function collectNow(env: Env): Promise<void> {
  await collectDueDirectSubscriptions(env, new Date());
}

/**
 * Direct subscription collection (PRO-2493): signs new pulls, each admitted through
 * `assertMoneyStartAdmitted` as the subscription's mandate. It starts money, so it runs only where
 * the module is served: in channel, or as a private preview, where admission refuses every
 * organization the allowlist does not name.
 */
export const subscriptionsCollectCron = defineCron({
  name: "collect-subscriptions",
  schedule: "*/5 * * * *",
  scope: "cluster",
  effect: "starts",
  enabled: isSubscriptionsServed,
  run: collectNow,
});
