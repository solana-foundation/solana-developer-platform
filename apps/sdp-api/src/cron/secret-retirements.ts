import { getDb } from "@/db/client";
import { eraseExpiredFireblocksCsrs } from "@/services/custody/fireblocks-registration.service";
import { retireDeletedOrganizationSecrets } from "@/services/jobs/retire-deleted-organization-secrets";
import { retireOrphanedSecrets } from "@/services/jobs/retire-orphaned-secrets";
import { alwaysEnabled, defineCron } from "./define-cron";

/**
 * Orphaned secret retirement. Every five minutes rather than every minute: the queue is empty
 * unless a destroy failed, and a queued row's own backoff starts at five minutes. Behind no
 * flag: the queue holds credentials already orphaned, so cleanup outlives whichever feature
 * queued them. Deleted organizations' secrets move to their terminal states first, so the
 * versions they queue are destroyed in the same tick.
 */
export const secretRetirementsCron = defineCron({
  name: "retire-secrets",
  schedule: "*/5 * * * *",
  scope: "global",
  effect: "observes",
  enabled: alwaysEnabled,
  run: async (env) => {
    // A failed sweep never holds back the existing cleanup: its error is
    // rethrown once the queue has drained.
    let deletedFailure: unknown = null;
    try {
      const deleted = await retireDeletedOrganizationSecrets(env);
      if (deleted.failed > 0)
        deletedFailure = new Error(
          `Deleted organization secret retirement failed for ${deleted.failed} org(s)`
        );
    } catch (error) {
      deletedFailure = error;
    }
    await eraseExpiredFireblocksCsrs(getDb(env));
    await retireOrphanedSecrets(env);
    if (deletedFailure !== null) throw deletedFailure;
  },
});
