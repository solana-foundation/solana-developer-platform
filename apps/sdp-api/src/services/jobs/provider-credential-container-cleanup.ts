import { isCredentialSecretVersionLive } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { getLogger } from "@/runtime/logger";
import { CredentialSecretStoreError } from "@/services/credential-secret-store";
import {
  destroyCredentialVersion,
  listCredentialVersions,
} from "@/services/custody/safe-proxy-credentials";
import {
  type CredentialSecretContainerRow,
  ProviderCredentialSecretCleanupStore,
  type RetainedProviderCredentialSecretRow,
} from "@/services/stores/provider-credential-secret-cleanup.store";
import type { Env } from "@/types/env";

export interface GcpContainerScanResult {
  scanned: string[];
  failed: string[];
  cleaned: number;
  skipped: number;
  deferred?: number;
  deadlineReached?: true;
}

// Inventory validates the GCP project; references within its container may
// spell that project as either its ID or number.
function relativeVersionRef(ref: string): string {
  return ref.replace(/^projects\/[^/]+\//, "");
}

/** The owner throttles retries. Work can come from any credential sharing its secret. */
export async function scanGcpCredentialContainers(
  env: Env,
  options: { now?: Date; limit?: number; deadlineMs?: number } = {}
): Promise<GcpContainerScanResult> {
  const deadlineMs = options.deadlineMs ?? performance.now() + 100_000;
  if (!Number.isFinite(deadlineMs)) throw new Error("Cleanup deadline must be finite");
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadlineMs - performance.now())));
  const store = new ProviderCredentialSecretCleanupStore(getDb(env));
  const result: GcpContainerScanResult = { scanned: [], failed: [], cleaned: 0, skipped: 0 };
  const failed = new Set<string>();
  function assertContainerOwnership(
    owner: CredentialSecretContainerRow,
    rows: RetainedProviderCredentialSecretRow[]
  ): void {
    if (
      rows.some(
        (row) => row.organization_id !== owner.organization_id || row.provider !== owner.provider
      )
    ) {
      throw new Error("Managed container has inconsistent Credential ownership");
    }
  }
  const expired = () => performance.now() >= deadlineMs || signal.aborted;
  function checkDeadline(): void {
    if (expired()) throw new DOMException("Cleanup deadline reached", "TimeoutError");
  }
  function failure(owner: CredentialSecretContainerRow, error: unknown, versionRef?: string): void {
    failed.add(owner.secret_ref);
    getLogger().error(
      {
        organizationId: owner.organization_id,
        containerOwnerCredentialId: owner.id,
        secretRef: owner.secret_ref,
        secretVersionRef: versionRef,
        provider: owner.provider,
        reason: "secret_cleanup_failed",
        errorName: error instanceof Error ? error.name : "UnknownError",
      },
      "provider_credential_orphan_risk"
    );
  }
  async function destroyVersion(
    owner: CredentialSecretContainerRow,
    versionRef: string,
    credentialId?: string
  ): Promise<void> {
    let outcome: "confirmed_destroyed" | "already_absent" = "confirmed_destroyed";
    try {
      await destroyCredentialVersion(env, versionRef, {
        signal,
        organizationId: owner.organization_id,
      });
    } catch (error) {
      if (error instanceof CredentialSecretStoreError && error.code === "MISSING_SECRET") {
        outcome = "already_absent";
      } else {
        if (expired()) {
          getLogger().warn(
            {
              organizationId: owner.organization_id,
              containerOwnerCredentialId: owner.id,
              providerCredentialId: credentialId,
              secretRef: owner.secret_ref,
              secretVersionRef: versionRef,
              outcome: "destruction_unconfirmed",
              reason: "cleanup_deadline_reached",
            },
            "provider_credential_secret_destruction_unconfirmed"
          );
        }
        throw error;
      }
    }
    getLogger().info(
      {
        organizationId: owner.organization_id,
        containerOwnerCredentialId: owner.id,
        providerCredentialId: credentialId,
        secretRef: owner.secret_ref,
        secretVersionRef: versionRef,
        outcome,
        kind: credentialId ? "retained_version" : "unreferenced_version",
      },
      "provider_credential_secret_destroyed"
    );
  }
  async function destroyKnown(
    owner: CredentialSecretContainerRow,
    row: RetainedProviderCredentialSecretRow
  ): Promise<void> {
    if (!row.secret_version_ref) return;
    checkDeadline();
    const candidate = await store.fenceGcpCleanupCandidate({
      id: row.id,
      expectedSecretVersionRef: row.secret_version_ref,
    });
    checkDeadline();
    if (!candidate) {
      result.skipped += 1;
      return;
    }
    // Record acknowledged destruction even if there is no time left to clear its marker.
    await destroyVersion(owner, row.secret_version_ref, row.id);
    checkDeadline();
    const cleared = await store.completeExactCleanup({
      id: candidate.id,
      expectedSecretVersionRef: row.secret_version_ref,
      expectedRetentionExpiresAt: candidate.secret_retention_expires_at,
    });
    result[cleared ? "cleaned" : "skipped"] += 1;
    checkDeadline();
  }
  async function prepareForOrphanCleanup(
    owner: CredentialSecretContainerRow,
    rows: RetainedProviderCredentialSecretRow[],
    handled: Set<string>
  ): Promise<boolean> {
    // Exact retained refs remain retryable even when list omits an already-destroyed version.
    const pending = await store.listPendingDestructions(owner, 25);
    checkDeadline();
    for (const row of pending) {
      if (!row.secret_version_ref) continue;
      handled.add(row.secret_version_ref);
      try {
        await destroyKnown(owner, row);
      } catch (error) {
        if (expired()) throw error;
        failure(owner, error, row.secret_version_ref);
      }
    }
    checkDeadline();
    // A writer may still adopt its version. Cancellation or finalization decides
    // whether a subsequent tick needs an inventory at all.
    if (rows.some((row) => row.status === "creating")) {
      result.skipped += 1;
      return false;
    }
    return true;
  }

  async function cleanupListedVersion(
    owner: CredentialSecretContainerRow,
    versionRef: string,
    credentials: RetainedProviderCredentialSecretRow[]
  ): Promise<void> {
    const references = credentials.filter(
      (row) =>
        row.secret_version_ref !== null &&
        relativeVersionRef(row.secret_version_ref) === relativeVersionRef(versionRef)
    );
    if (references.length > 1) throw new Error("GCP version has multiple Credential owners");
    if (references[0]) return destroyKnown(owner, references[0]);
    if (credentials.some((row) => row.status === "creating")) {
      result.skipped += 1;
      return;
    }
    // Only SDP writes this namespace; a later writer creates a new version outside
    // this inventory, and cancelled writers cannot adopt a version from it.
    await destroyVersion(owner, versionRef);
    result.cleaned += 1;
  }

  async function cleanupFireblocksKey(
    owner: CredentialSecretContainerRow,
    rows: RetainedProviderCredentialSecretRow[],
    handled: Set<string>
  ): Promise<void> {
    // The join writes a separate version. The CSR identifies the old key even
    // before Secret Manager's version listing catches up.
    const key = await store.fireblocksKeyVersion(owner);
    checkDeadline();
    if (
      owner.provider !== "fireblocks" ||
      !relativeVersionRef(key).startsWith(`${relativeVersionRef(owner.secret_ref)}/versions/`) ||
      rows.some(
        (row) =>
          row.secret_version_ref !== null &&
          relativeVersionRef(row.secret_version_ref) === relativeVersionRef(key)
      )
    ) {
      throw new Error("Fireblocks setup key is not an unreferenced version of this secret");
    }
    await destroyVersion(owner, key);
    result.cleaned += 1;
    handled.add(key);
    checkDeadline();
    await store.completeInitialCleanup(owner, now);
    checkDeadline();
  }

  async function cleanupInventory(
    owner: CredentialSecretContainerRow,
    handled: Set<string>
  ): Promise<boolean> {
    const versions = await listCredentialVersions(env, owner.secret_ref, {
      signal,
      organizationId: owner.organization_id,
    });
    checkDeadline();
    // Decisions use a fresh primary-DB snapshot AFTER the inventory.
    const credentials = await store.listContainerCredentials(owner.secret_ref);
    checkDeadline();
    assertContainerOwnership(owner, credentials);
    for (const version of versions) {
      checkDeadline();
      if (!isCredentialSecretVersionLive(version.state) || handled.has(version.ref)) continue;
      handled.add(version.ref);
      try {
        await cleanupListedVersion(owner, version.ref, credentials);
      } catch (error) {
        if (expired()) throw error;
        failure(owner, error, version.ref);
      }
    }
    checkDeadline();
    return !failed.has(owner.secret_ref) && !credentials.some((row) => row.status === "creating");
  }

  async function scan(owner: CredentialSecretContainerRow): Promise<void> {
    await store.cancelStaleCreations(owner);
    checkDeadline();
    const rows = await store.listContainerCredentials(owner.secret_ref);
    assertContainerOwnership(owner, rows);
    checkDeadline();
    const initial = rows.find((row) => row.id === owner.id);
    if (!initial) throw new Error("Missing credential container owner");
    const handled = new Set<string>();
    switch (initial.initial_cleanup) {
      case "inventory":
        await store.importLegacyConfirmations(owner);
        checkDeadline();
        if (!(await prepareForOrphanCleanup(owner, rows, handled))) return;
        if (await cleanupInventory(owner, handled)) {
          await store.completeInitialCleanup(owner, now);
        }
        return;
      case "fireblocks_key":
        if (!(await prepareForOrphanCleanup(owner, rows, handled))) return;
        await cleanupFireblocksKey(owner, rows, handled);
        break;
      case "none":
        if (!(await prepareForOrphanCleanup(owner, rows, handled))) return;
        break;
      default: {
        const unhandled: never = initial.initial_cleanup;
        throw new Error(`Unhandled initial credential cleanup: ${String(unhandled)}`);
      }
    }
    if (rows.some((row) => row.unknown_write)) await cleanupInventory(owner, handled);
  }

  if (expired()) return { ...result, deadlineReached: true, deferred: 0 };
  const now = options.now ?? new Date();
  let owners: CredentialSecretContainerRow[];
  try {
    owners = await store.listDueContainers(now, Math.min(options.limit ?? 25, 25));
  } catch (error) {
    if (expired()) return { ...result, deadlineReached: true, deferred: 0 };
    throw error;
  }
  if (expired()) return { ...result, deadlineReached: true, deferred: owners.length };
  for (const [index, owner] of owners.entries()) {
    try {
      checkDeadline();
      // Claim before contacting Safe Proxy, including when retrying a failed destroy.
      if (!(await store.advanceContainerScan(owner, now))) continue;
      checkDeadline();
      await scan(owner);
      result.scanned.push(owner.secret_ref);
    } catch (error) {
      if (expired()) {
        result.deadlineReached = true;
        result.deferred = owners.length - index;
        getLogger().warn(
          {
            organizationId: owner.organization_id,
            containerOwnerCredentialId: owner.id,
            provider: owner.provider,
            reason: "cleanup_deadline_reached",
            outcome: "scan_incomplete",
          },
          "provider_credential_cleanup_interrupted"
        );
        break;
      }
      failure(owner, error);
    }
  }
  result.failed = [...failed];
  return result;
}
