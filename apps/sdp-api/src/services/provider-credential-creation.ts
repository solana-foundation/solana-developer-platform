import type { Context } from "hono";
import { getDb } from "@/db/client";
import { conflict, internalError, providerUnavailable } from "@/lib/errors";
import { describeError, logEvent } from "@/runtime/money-path-events";
import type { StoredCredentialSecret } from "@/services/credential-secret-store";
import { destroyCredentialVersion } from "@/services/custody/safe-proxy-credentials";
import {
  type ProviderCredentialRow,
  ProviderCredentialStore,
} from "@/services/stores/provider-credential.store";
import { ProviderCredentialSecretCleanupStore } from "@/services/stores/provider-credential-secret-cleanup.store";
import type { Env } from "@/types/env";

const REFUSED_VERSION_DESTROY_TIMEOUT_MS = 5_000;

/** A reserved write is not a successful submission and must never be replayed as one. */
export function assertCredentialCreationSettled(credential: ProviderCredentialRow): void {
  if (credential.status === "creating") {
    throw providerUnavailable("Credential creation has not completed; retry the same request");
  }
  if (
    credential.status === "deactivated" &&
    credential.last_failure_code === "secret_creation_abandoned"
  ) {
    throw conflict("Credential creation was cancelled; start a new attempt");
  }
}

/**
 * The conditional UPDATE waits for any uncertain finalization COMMIT and cannot
 * cancel an adopted secret. No external destroy is safe merely because a read failed.
 * If this write fails too, the persisted creating row remains recoverable by cleanup.
 */
export async function recoverCredentialCreation(
  c: Context<{ Bindings: Env }>,
  organizationId: string,
  credentialId: string,
  written?: StoredCredentialSecret
): Promise<
  | { kind: "adopted"; credential: ProviderCredentialRow }
  | { kind: "abandoned" }
  | { kind: "unknown" }
> {
  try {
    return await getDb(c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      const credential = await store.findCredential(credentialId, { lock: true });
      if (!credential || credential.organization_id !== organizationId) {
        return { kind: "unknown" as const };
      }
      if (
        credential.status === "creating" ||
        credential.last_failure_code === "secret_creation_abandoned"
      ) {
        if (credential.status === "creating") {
          if (!(await store.abandonCredentialCreation({ organizationId, credentialId }))) {
            throw new Error("Credential creation could not be cancelled under its lock");
          }
        }
        if (
          written?.storageBackend === "gcp_secret_manager" &&
          written.secretRef &&
          written.secretVersionRef
        ) {
          await new ProviderCredentialSecretCleanupStore(tx).recordAcknowledgedGcpVersion({
            id: credentialId,
            secretRef: written.secretRef,
            secretVersionRef: written.secretVersionRef,
          });
        }
        return { kind: "abandoned" as const };
      }
      return { kind: "adopted" as const, credential };
    });
  } catch (error) {
    logEvent("error", {
      event: "sdp_api_credential_creation_failure",
      stage: "abandon",
      organization_id: organizationId,
      provider_credential_id: credentialId,
      request_id: c.get("requestId"),
      ...describeError(error),
    });
    return { kind: "unknown" };
  }
}

export async function abandonRefusedCredential(
  c: Context<{ Bindings: Env }>,
  organizationId: string,
  credentialId: string,
  provider: "privy" | "fireblocks",
  written: StoredCredentialSecret
): Promise<"abandoned" | "unknown"> {
  const recovered = await recoverCredentialCreation(c, organizationId, credentialId, written);
  switch (recovered.kind) {
    case "abandoned":
      await destroyRefusedVersion(c, organizationId, credentialId, provider, written);
      return "abandoned";
    case "unknown":
      return "unknown";
    case "adopted":
      throw internalError();
    default: {
      const unhandled: never = recovered;
      throw new Error(`Unhandled credential creation recovery: ${String(unhandled)}`);
    }
  }
}

async function destroyRefusedVersion(
  c: Context<{ Bindings: Env }>,
  organizationId: string,
  credentialId: string,
  provider: "privy" | "fireblocks",
  written: StoredCredentialSecret
): Promise<void> {
  if (!written.secretVersionRef) return;
  try {
    await destroyCredentialVersion(
      c.env,
      written.secretVersionRef,
      AbortSignal.timeout(REFUSED_VERSION_DESTROY_TIMEOUT_MS)
    );
  } catch (error) {
    logEvent("warn", {
      event: "sdp_api_credential_creation_failure",
      stage: "refused_version_destroy",
      organization_id: organizationId,
      provider_credential_id: credentialId,
      provider,
      request_id: c.get("requestId"),
      ...describeError(error),
    });
  }
}
