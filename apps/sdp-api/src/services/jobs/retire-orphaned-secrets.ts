// Retries secret-version destroys that failed at request time.
//
// Retiring a credential's secret version happens after the rotation or delete it
// follows has already committed, so it cannot fail the request — a backend error is
// queued (secret_retirements) instead. This drains that queue. Until it existed, a
// single failed destroy left the superseded credential readable in Secret Manager
// forever, with nothing referencing it and nothing retrying.

import { createSecretRetirementsRepository } from "@/db/repositories/repository-factory";
import { getLogger } from "@/runtime/logger";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import { destroyCredentialVersion } from "@/services/custody/safe-proxy-credentials";
import type { Env } from "@/types/env";

// A tick's worth of work. The queue only grows when the backend is failing, so this is a
// drain rate rather than a throughput target.
const BATCH_SIZE = 25;
const BASE_RETRY_MINUTES = 5;
const MAX_RETRY_MINUTES = 6 * 60;

export interface RetireSecretsResult {
  retired: number;
  failed: number;
}

// Exponential backoff, capped: a permission error that needs a human should not be
// retried every minute for days, but the row is never abandoned — an orphaned credential
// stays queued until it is actually destroyed.
function nextAttemptIso(now: Date, attemptCount: number): string {
  const minutes = Math.min(BASE_RETRY_MINUTES * 2 ** attemptCount, MAX_RETRY_MINUTES);
  return new Date(now.getTime() + minutes * 60 * 1000).toISOString();
}

function isMissingVersion(error: unknown): boolean {
  return error instanceof CredentialSecretStoreError && error.code === "MISSING_SECRET";
}

export async function retireOrphanedSecrets(
  env: Env,
  now = new Date()
): Promise<RetireSecretsResult> {
  const result: RetireSecretsResult = { retired: 0, failed: 0 };
  const repo = createSecretRetirementsRepository(env);

  const dueBefore = now.toISOString();
  const due = await repo.listDueRetirements({ dueBefore, limit: BATCH_SIZE });
  if (due.length === 0) {
    return result;
  }

  for (const row of due) {
    // Claim before destroying, never after listing. A version's obligation can
    // be cancelled by the transaction that references it at any moment, and
    // destroying is an external side effect that cannot be rolled back — so the
    // row is taken first, and a row that cannot be taken is one somebody else
    // is entitled to. Without this the destroy could land on a version that a
    // just-committed credential row points at.
    const claimed = await repo.claimRetirement({
      id: row.id,
      expectedAttemptCount: row.attempt_count,
      dueBefore,
      nextAttemptAt: nextAttemptIso(now, row.attempt_count + 1),
    });
    if (!claimed) {
      continue;
    }

    try {
      if (row.storage_backend !== "gcp_secret_manager") {
        throw new Error(`Unknown credential storage backend: ${row.storage_backend}`);
      }
      await destroyCredentialVersion(env, row.secret_version_ref);
      await repo.deleteRetirement(row.id);
      result.retired += 1;
    } catch (error) {
      // Predicted versions can remain absent when their write never happened.
      // An already-destroyed version is confirmed by the store, not by a
      // FAILED_PRECONDITION message, which can have other causes.
      if (isMissingVersion(error)) {
        await repo.deleteRetirement(row.id);
        result.retired += 1;
        continue;
      }
      // The claim already counted this attempt and set the next one, so only
      // the reason is left to record.
      const reason = error instanceof Error ? error.message : String(error);
      await repo.recordRetirementFailure({ id: row.id, error: reason });
      result.failed += 1;
      getLogger().error(
        {
          secretVersionRef: row.secret_version_ref,
          sourceId: row.source_id,
          attemptCount: row.attempt_count + 1,
          error: reason,
          reason: "secret_cleanup_retry_failed",
        },
        "secret_retirement_orphan_risk"
      );
    }
  }

  return result;
}
