// Retires every secret a deleted organization still holds.
//
// Clerk's `organization.deleted` soft-deletes the organization; its Credentials,
// CSR keys and other ciphertext stay behind unless something moves them. The
// webhook calls `retireOrganizationSecrets` for the one organization, and the
// `retire-deleted-organization-secrets` cron sweeps every deleted organization that still holds a
// secret, which also covers deletions made before this existed. Both only move
// rows into their stores' terminal states (see DeletedOrganizationSecretsStore);
// the existing cleanup jobs do the destroying.

import { getDb } from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import {
  DeletedOrganizationSecretsStore,
  type OrganizationSecretRetirement,
} from "@/services/stores/deleted-organization-secrets.store";
import type { Env } from "@/types/env";

const SWEEP_LIMIT = 25;

/** How long a deleted organization may wait on custody work before the sweep warns. */
const WAIT_WARNING_MS = 24 * 60 * 60 * 1000;

/**
 * Stop the organization's in-flight custody work, then retire its secrets once
 * nothing needs them to cancel at the provider. Idempotent.
 */
export async function retireOrganizationSecrets(
  env: Env,
  organizationId: string
): Promise<OrganizationSecretRetirement> {
  const db = getDb(env);
  const store = new DeletedOrganizationSecretsStore(db);
  // Transfer proposals re-admit in the recovery sweep, which refuses a deleted
  // organization and cancels at the provider. Sign-only requests never re-admit,
  // so they are stopped here and the Fireblocks reconciliation cancels them.
  await store.requestTransferProposalRecheck(organizationId, new Date().toISOString());
  // One failed stop never skips the rest; retirement still waits on it, and
  // the next sweep asks again.
  for (const proposal of await store.listActiveSigningProposals(organizationId)) {
    try {
      await new FireblocksProposalsRepository(db, {
        organizationId,
        projectId: proposal.project_id,
      }).requestCancellation(proposal.id, "request_ended");
    } catch (error) {
      getLogger().error(
        { organizationId, proposalId: proposal.id, ...describeError(error) },
        "deleted_organization_signing_stop_failed"
      );
    }
  }
  const retirement = await store.retire(organizationId);
  switch (retirement.outcome) {
    case "retired":
      getLogger().info(
        { organizationId, ...retirement.retired },
        "deleted_organization_secrets_retired"
      );
      break;
    case "blocked_by_unreadable_deadlines":
      getLogger().warn(
        { organizationId, ...retirement.retired },
        "deleted_organization_secrets_blocked_by_unreadable_deadlines"
      );
      break;
    case "awaiting_custody_work": {
      getLogger().info(
        { organizationId, waitingMs: retirement.waitingMs },
        "deleted_organization_secrets_awaiting_custody_work"
      );
      break;
    }
    case "not_deleted":
      break;
    default: {
      const exhaustive: never = retirement;
      throw new Error(`Unknown retirement outcome: ${JSON.stringify(exhaustive)}`);
    }
  }
  return retirement;
}

export interface RetireDeletedOrganizationSecretsResult {
  retired: number;
  waiting: number;
  failed: number;
}

/** System sweep over deleted organizations that still hold a secret. */
export async function retireDeletedOrganizationSecrets(
  env: Env
): Promise<RetireDeletedOrganizationSecretsResult> {
  const result: RetireDeletedOrganizationSecretsResult = { retired: 0, waiting: 0, failed: 0 };
  const store = new DeletedOrganizationSecretsStore(getDb(env));
  const organizationIds = await store.listHolding(SWEEP_LIMIT);
  for (const organizationId of organizationIds) {
    try {
      const retirement = await retireOrganizationSecrets(env, organizationId);
      switch (retirement.outcome) {
        case "retired":
          result.retired += 1;
          break;
        case "awaiting_custody_work":
          result.waiting += 1;
          break;
        case "blocked_by_unreadable_deadlines":
        case "not_deleted":
          break;
        default: {
          const exhaustive: never = retirement;
          throw new Error(`Unknown retirement outcome: ${JSON.stringify(exhaustive)}`);
        }
      }
    } catch (error) {
      result.failed += 1;
      getLogger().error(
        { organizationId, ...describeError(error) },
        "deleted_organization_secret_retirement_failed"
      );
    }
  }
  // Counted over every waiting organization, not just this batch, so a wait
  // past a day warns however many organizations are queued. A wait whose start
  // is unreadable may already be past a day, so it warns too. A proposal or
  // operation that never reaches a terminal result is what alerting keys on.
  const summary = await store.waitingSummary();
  const { waiting, oldestWaitingMs, unknownWaits, blockedByUnreadableDeadlines } = summary;
  if (
    blockedByUnreadableDeadlines > 0 ||
    unknownWaits > 0 ||
    (oldestWaitingMs !== null && oldestWaitingMs > WAIT_WARNING_MS)
  ) {
    getLogger().warn(summary, "deleted_organization_secrets_wait_summary");
  } else if (waiting > 0) {
    getLogger().info(summary, "deleted_organization_secrets_wait_summary");
  }
  return result;
}
