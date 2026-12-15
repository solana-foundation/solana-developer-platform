import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { scanGcpCredentialContainers } from "./provider-credential-container-cleanup";

export interface CleanupProviderCredentialSecretsResult {
  cleaned: number;
  skipped: number;
  failed: number;
  deferred?: number;
  deadlineReached?: true;
}

export async function cleanupRetiredProviderCredentialSecrets(
  env: Env,
  options: { deadlineMs?: number } = {}
): Promise<CleanupProviderCredentialSecretsResult> {
  const deadlineMs = options.deadlineMs ?? performance.now() + 100_000;
  if (!Number.isFinite(deadlineMs)) throw new Error("Cleanup deadline must be finite");
  const result: CleanupProviderCredentialSecretsResult = { cleaned: 0, skipped: 0, failed: 0 };
  // ponytail: SQL waits retain the existing client behavior; admission and HTTP,
  // not an outstanding SQL wait, are bounded by this deadline.
  const scanned = await scanGcpCredentialContainers(env, { deadlineMs });
  result.cleaned += scanned.cleaned;
  result.skipped += scanned.skipped;
  result.failed += scanned.failed.length;
  if (scanned.deadlineReached) {
    result.deadlineReached = true;
    result.deferred = scanned.deferred;
    getLogger().info({ ...result }, "provider_credential_cleanup_deferred");
  }
  if (result.failed > 0)
    throw new Error(`Provider Credential secret cleanup failed for ${result.failed} row(s)`);
  return result;
}
