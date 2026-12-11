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
