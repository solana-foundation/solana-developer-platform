import { retireDeletedOrganizationSecrets } from "@/services/jobs/retire-deleted-organization-secrets";
import { alwaysEnabled, defineCron } from "./define-cron";

/**
 * Deleted organizations' secrets, moved to their stores' terminal states; `retire-secrets` and
 * the Credential cleanup destroy them on their own schedules. Behind no flag: a deleted
 * organization's secrets outlive whichever feature stored them.
 */
export const deletedOrganizationSecretsCron = defineCron({
  name: "retire-deleted-organization-secrets",
  schedule: "*/5 * * * *",
  scope: "global",
  effect: "observes",
  enabled: alwaysEnabled,
  run: async (env) => {
    const result = await retireDeletedOrganizationSecrets(env);
    if (result.failed > 0)
      throw new Error(`Deleted organization secret retirement failed for ${result.failed} org(s)`);
  },
});
