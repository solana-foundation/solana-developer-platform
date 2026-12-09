import { eraseExpiredFireblocksCsrs } from "@/services/custody/fireblocks-registration.service";
import { retireOrphanedSecrets } from "@/services/jobs/retire-orphaned-secrets";
import { alwaysEnabled, defineCron } from "./define-cron";

const CSR_ERASE_BUDGET_MS = 60_000;

/**
 * Orphaned secret retirement. Every five minutes rather than every minute: the queue is empty
 * unless a destroy failed, and a queued row's own backoff starts at five minutes. Behind no
 * flag: the queue holds credentials already orphaned, so cleanup outlives whichever feature
 * queued them.
 */
export const secretRetirementsCron = defineCron({
  name: "retire-secrets",
  schedule: "*/5 * * * *",
  scope: "global",
  effect: "observes",
  enabled: alwaysEnabled,
  run: async (env) => {
    await eraseExpiredFireblocksCsrs(env, { deadlineMs: performance.now() + CSR_ERASE_BUDGET_MS });
    await retireOrphanedSecrets(env);
  },
});
