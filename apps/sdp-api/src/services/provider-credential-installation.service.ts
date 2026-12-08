import type { Sender } from "@sdp/custody/provider";
import { normalizePrivyWalletId } from "@sdp/custody/provider-wallet-ids";
import { getFireblocksVault } from "@sdp/custody/providers/fireblocks/vaults";
import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import {
  findPrivyWalletByExternalId,
  type ProvisionPrivyResult,
} from "@sdp/custody/providers/privy/provisioning";
import { SigningError } from "@sdp/custody/signing";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { ByokCustodyProvider, ProviderPolicyCheck } from "@sdp/types/custody";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { Context } from "hono";
import { type DatabaseClient, getDb } from "@/db/client";
import { isPostgresUniqueViolation, parsePostgresJsonOr } from "@/db/postgres-utils";
import { getAuth, requireProjectId } from "@/lib/auth";
import {
  AppError,
  conflict,
  forbidden,
  internalError,
  notFound,
  providerUnavailable,
} from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { type AuditIntent, AuditService } from "@/services/audit.service";
import * as credentialSecretStore from "@/services/credential-secret-store";
import {
  type CredentialSecretPayload,
  type CredentialSecretStore,
  CredentialSecretStoreError,
  type StoredCredentialSecret,
} from "@/services/credential-secret-store";
import {
  type ByokAccountFields,
  byokAccountFields,
  byokCredentialRef,
  checkByokCredential,
  parseByokCredential,
} from "@/services/custody/byok-credential";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";
import {
  createWalletWithCredential,
  providerCheckSender,
} from "@/services/custody/signing/admitted-signer";
import type { CustodyCredential } from "@/services/custody/signing/safe-proxy-sender";
import {
  admitByokCustodySetup,
  type CustodySetupAdmission,
  refuseCustodySetup,
} from "@/services/provider-availability.service";
import {
  decideInstallation,
  type InstallationConflictReason,
  type InstallationDecisions,
  installationFactsFromConnection,
} from "@/services/provider-credential-installation";
import type { SafeProviderCredential } from "@/services/provider-credential-submission.service";
import { destroySecretVersion, queueOrphanedSecretVersion } from "@/services/secret-retirement";
import { CustodyPolicyStore } from "@/services/stores/custody-policy.store";
import {
  getPendingFireblocksVaultIds,
  getPendingWalletLabel,
  type InstallationConnectionState,
  ProviderCredentialStore,
} from "@/services/stores/provider-credential.store";
import type { Env } from "@/types/env";

const INSTALLATION_UNAVAILABLE_MESSAGE = "Provider credential installation is unavailable";

type CompletionStatus = "running" | "success" | "failed" | "retry_unknown";
type CompletionFailureCode =
  | "invalid_credentials"
  | "provider_response_unknown"
  | "provider_account_already_connected"
  | "wallet_conflict";

interface SafeCompletion {
  status: CompletionStatus;
  attemptedAt: string;
  code?: CompletionFailureCode;
}

export interface SafeInstallationConnection {
  id: string;
  provider: ByokCustodyProvider;
  label: string;
  status: InstallationConnectionState["status"];
  completion: SafeCompletion | null;
  providerPolicy?: ProviderPolicyCheck;
  walletLabel?: string;
  canComplete: boolean;
  canReplaceCredentials: boolean;
  canCancel: boolean;
}

export interface ProviderCredentialCompletionResult {
  providerCredential: SafeProviderCredential;
  connectionId: string;
  completion: SafeCompletion;
}

interface InstallationContext {
  c: Context<{ Bindings: Env }>;
  db: DatabaseClient;
  store: ProviderCredentialStore;
  audit: AuditService;
  organizationId: string;
  projectId: string;
  userId: string;
}

interface LoadedInstallation {
  target: InstallationConnectionState;
  admission: CustodySetupAdmission;
  decisions: InstallationDecisions;
}

type ProviderOutcome =
  | {
      kind: "success";
      wallet: ProvisionPrivyResult & { label?: string };
      additionalWallets?: Array<ProvisionPrivyResult & { label?: string }>;
    }
  | {
      kind: "failed";
      code: "invalid_credentials" | "provider_account_already_connected" | "wallet_conflict";
    }
  | { kind: "retry_unknown" }
  | { kind: "replay"; installation: LoadedInstallation };

export async function getProviderCredentialInstallation(
  c: Context<{ Bindings: Env }>,
  connectionId: string
): Promise<{ connection: SafeInstallationConnection }> {
  const context = createInstallationContext(c);
  const loaded = await loadInstallation(context, connectionId);
  return {
    connection: {
      ...projectConnection(loaded),
      providerPolicy: await new CustodyPolicyStore(context.db).read(
        context.organizationId,
        context.projectId,
        { connectionId }
      ),
    },
  };
}

export async function deactivateCustodyConnection(
  c: Context<{ Bindings: Env }>,
  connectionId: string
): Promise<{ custodyConnection: SafeInstallationConnection }> {
  const context = createInstallationContext(c);
  const loaded = await loadInstallation(context, connectionId);
  if (loaded.target.status === "deactivated") {
    return { custodyConnection: projectConnection(loaded) };
  }
  if (loaded.target.status !== "failed" && loaded.target.status !== "active") {
    await auditConnectionDeactivationRefusal(context, loaded.target, "invalid_state");
    throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
  }
  if (
    await context.store.hasActiveInstallationWallet(
      context.organizationId,
      context.projectId,
      connectionId
    )
  ) {
    await auditConnectionDeactivationRefusal(context, loaded.target, "active_wallets");
    throw conflict("Connection cannot be deactivated while it has active wallets");
  }
  const intent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "deactivate",
    resourceType: "custody_connection",
    resourceId: connectionId,
    metadata: {
      event: "custody_connection_deactivation_started",
      provider: loaded.target.provider,
    },
  });
  let changed = false;
  let refusedTarget = loaded.target;
  let refusalReason: ConnectionDeactivationRefusalReason | undefined;
  let result: SafeInstallationConnection;
  try {
    result = await context.db.transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      if (
        !(await store.lockAuthorizedProjects(context.organizationId, context.userId, [
          context.projectId,
        ]))
      ) {
        throw forbidden("Requested project is not accessible");
      }
      const target = await store.findInstallationConnection(
        context.organizationId,
        context.projectId,
        connectionId,
        { lock: true }
      );
      if (!target) throw notFound("Custody Connection");
      refusedTarget = target;
      if (target.status !== "deactivated") {
        if (target.status !== "failed" && target.status !== "active") {
          refusalReason = "invalid_state";
          throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
        }
        if (
          await store.hasActiveInstallationWallet(
            context.organizationId,
            context.projectId,
            connectionId
          )
        ) {
          refusalReason = "active_wallets";
          throw conflict("Connection cannot be deactivated while it has active wallets");
        }
        if (
          !(await store.deactivateInstallationConnection({
            organizationId: context.organizationId,
            projectId: context.projectId,
            connectionId,
            credentialId: target.provider_credential_id,
            credentialStatus: target.credential_status,
            observedStatus: target.status,
          }))
        ) {
          refusalReason = "concurrent_change";
          throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
        }
        changed = true;
      }
      const deactivated = { ...target, status: "deactivated" as const };
      return projectConnection({
        target: deactivated,
        admission: loaded.admission,
        decisions: decideInstallation(
          installationFactsFromConnection(
            deactivated,
            await store.getDatabaseNowMs(),
            loaded.admission
          )
        ),
      });
    });
  } catch (error) {
    if (changed) {
      // Preserve the durable intent when the commit outcome cannot be established.
      throw providerUnavailable("Connection deactivation outcome is temporarily unknown");
    }
    await completeInstallationCriticalNoop(
      context,
      intent,
      "custody_connection_deactivation_not_committed"
    );
    if (refusalReason) {
      await auditConnectionDeactivationRefusal(context, refusedTarget, refusalReason);
    }
    throw error;
  }
  if (changed) {
    await context.audit.completeCritical(c, intent, {
      metadata: { event: "custody_connection_deactivated", provider: loaded.target.provider },
    });
  } else {
    await completeInstallationCriticalNoop(
      context,
      intent,
      "custody_connection_deactivation_replayed"
    );
  }
  return { custodyConnection: result };
}

type ConnectionDeactivationRefusalReason = "invalid_state" | "active_wallets" | "concurrent_change";

async function auditConnectionDeactivationRefusal(
  context: InstallationContext,
  target: InstallationConnectionState,
  reasonCode: ConnectionDeactivationRefusalReason
): Promise<void> {
  const metadata = {
    event: "custody_connection_deactivation_blocked",
    provider: target.provider,
    scope: target.scope,
    projectId: context.projectId,
    providerCredentialId: target.provider_credential_id,
    connectionStatus: target.status,
    reasonCode,
  };
  try {
    await context.audit.log(context.c, {
      organizationId: context.organizationId,
      userId: context.userId,
      action: "blocked_deactivation",
      resourceType: "custody_connection",
      resourceId: target.id,
      status: "failure",
      metadata,
    });
  } catch {
    getLogger().error(
      {
        ...metadata,
        event: "audit_deactivation_refusal_persistence_failed",
        organizationId: context.organizationId,
        userId: context.userId,
        requestId: context.c.get("requestId"),
        resourceType: "custody_connection",
        resourceId: target.id,
      },
      "Connection deactivation was refused but its audit record was not persisted"
    );
  }
}

export async function completeProviderCredentialInstallation(
  c: Context<{ Bindings: Env }>,
  connectionId: string
): Promise<ProviderCredentialCompletionResult> {
  const { cluster } = currentClusterScope();
  const context = createInstallationContext(c);
  const loaded = await loadInstallation(context, connectionId);
  if (loaded.decisions.complete.kind === "replay") {
    return completionResult(loaded);
  }
  if (loaded.decisions.complete.kind === "disabled") {
    throw refuseCustodySetup(loaded.decisions.complete.refusal);
  }
  if (loaded.decisions.complete.kind === "conflict") {
    throw installationConflict(loaded.decisions.complete.reason);
  }

  const auditIntent = await context.audit.beginCritical(context.c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "check",
    resourceType: "custody_connection",
    resourceId: connectionId,
    metadata: {
      event: "provider_credential_installation_completion_started",
      provider: loaded.target.provider,
      scope: loaded.target.credential_scope,
      projectId: context.projectId,
      providerCredentialId: loaded.target.provider_credential_id,
    },
  });
  let canRecordFailureOutcome = true;
  let completionPersistencePending = false;
  let failureCode = "credential_storage_failed";

  try {
    const secretStore = createPersistedSecretStore(
      context.c.env,
      loaded.target.credential_storage_backend
    );
    const credential = await readByokCredential(secretStore, context.organizationId, loaded.target);
    failureCode = "completion_failed";
    const leaseToken = await acquireCompletionLease(context, loaded.target);
    if (!leaseToken) {
      canRecordFailureOutcome = false;
      await completeInstallationCriticalNoop(
        context,
        auditIntent,
        "provider_credential_installation_completion_not_admitted"
      );
      return resolveCompletionRace(context, connectionId);
    }
    const outcome = await executeCompletionMode(
      context,
      loaded.target,
      credential,
      leaseToken,
      loaded.decisions.complete.mode
    );
    if (outcome.kind === "replay") {
      canRecordFailureOutcome = false;
      await completeInstallationCriticalNoop(
        context,
        auditIntent,
        "provider_credential_installation_completion_replayed"
      );
      return completionResult(outcome.installation);
    }
    // Every persisted outcome can lose its COMMIT response, including a rejected credential.
    canRecordFailureOutcome = false;
    completionPersistencePending = true;
    const replay =
      outcome.kind === "success"
        ? await persistSuccess(
            context,
            loaded.target,
            leaseToken,
            outcome.wallet,
            outcome.additionalWallets
          )
        : outcome.kind === "retry_unknown"
          ? await persistRetryUnknown(context, loaded.target, leaseToken)
          : await persistFailure(context, loaded.target, leaseToken, outcome.code);
    if (replay) {
      if (replay.target.last_check_at === leaseToken) {
        await completeInstallationAudit(context, auditIntent, outcome, loaded.target, cluster);
      } else {
        await completeInstallationCriticalNoop(
          context,
          auditIntent,
          "provider_credential_installation_completion_replayed"
        );
      }
      completionPersistencePending = false;
      return completionResult(replay);
    }

    const completed = await loadInstallation(context, connectionId);
    await completeInstallationAudit(context, auditIntent, outcome, loaded.target, cluster);
    completionPersistencePending = false;

    if (outcome.kind === "failed") {
      if (outcome.code === "provider_account_already_connected") {
        throw installationConflict("provider_account_already_connected");
      }
      if (outcome.code === "wallet_conflict") {
        throw conflict("Custody wallet cannot be reconciled");
      }
    }
    return completionResult(completed);
  } catch (error) {
    if (completionPersistencePending) {
      getLogger().warn(
        {
          event: "sdp_api_credential_installation_audit_unresolved",
          organizationId: context.organizationId,
          projectId: context.projectId,
          provider: loaded.target.provider,
          providerCredentialId: loaded.target.provider_credential_id,
          connectionId,
          auditIntentId: auditIntent.id,
          requestId: context.c.get("requestId"),
          reasonCode: "completion_outcome_unknown",
        },
        "Installation completion requires reconciliation of its durable audit intent"
      );
    }
    if (canRecordFailureOutcome) {
      await context.audit.completeCritical(context.c, auditIntent, {
        status: "failure",
        metadata: { event: "provider_credential_installation_completion_failed", failureCode },
      });
    }
    throw error;
  }
}

export async function cancelProviderCredentialInstallation(
  c: Context<{ Bindings: Env }>,
  connectionId: string
): Promise<{ connection: SafeInstallationConnection }> {
  const context = createInstallationContext(c);
  const loaded = await loadInstallation(context, connectionId);
  if (loaded.decisions.cancel.kind === "replay") {
    await destroyGcpVersionBestEffort(c, loaded.target);
    return { connection: projectConnection(loaded) };
  }
  if (loaded.decisions.cancel.kind !== "execute") {
    throw installationConflict(
      loaded.decisions.cancel.kind === "conflict" ? loaded.decisions.cancel.reason : undefined
    );
  }
  const auditIntent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "deactivate",
    resourceType: "custody_connection",
    resourceId: connectionId,
    metadata: {
      provider: loaded.target.provider,
      event: "provider_credential_installation_cancellation_started",
      providerCredentialId: loaded.target.provider_credential_id,
    },
  });
  let canRecordFailureOutcome = true;

  try {
    let canceled: boolean;
    try {
      canRecordFailureOutcome = false;
      canceled = await context.db.transaction(async (tx) => {
        return new ProviderCredentialStore(tx).cancelInstallation({
          connectionId,
          providerCredentialId: loaded.target.provider_credential_id,
          expectedStatus: loaded.target.status as "pending" | "checking",
          expectedLastCheckStatus: loaded.target.last_check_status,
          expectedLastCheckAt: loaded.target.last_check_at,
        });
      });
      canRecordFailureOutcome = !canceled;
    } catch (transactionError) {
      let current: LoadedInstallation;
      try {
        current = await loadInstallation(context, connectionId);
      } catch {
        throw transactionError;
      }
      if (current.decisions.cancel.kind !== "replay") {
        canRecordFailureOutcome = true;
        throw transactionError;
      }

      await destroyGcpVersionBestEffort(c, current.target);
      // The row proves cancellation, but not which concurrent request committed it.
      // Keep this intent unresolved instead of emitting a duplicate domain outcome.
      return { connection: projectConnection(current) };
    }
    if (!canceled) {
      const current = await loadInstallation(context, connectionId);
      if (current.decisions.cancel.kind === "replay") {
        canRecordFailureOutcome = false;
        await completeInstallationCriticalNoop(
          context,
          auditIntent,
          "provider_credential_installation_cancellation_replayed"
        );
        await destroyGcpVersionBestEffort(c, current.target);
        return { connection: projectConnection(current) };
      }
      if (current.target.provider_account_fingerprint) {
        throw installationConflict("installation_completion_required");
      }
      if (
        current.target.status === "checking" &&
        current.decisions.cancel.kind === "conflict" &&
        current.decisions.cancel.reason === "completion_in_progress"
      ) {
        throw installationConflict("completion_in_progress");
      }
      throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
    }

    await destroyGcpVersionBestEffort(c, loaded.target);
    const result = await loadInstallation(context, connectionId);
    canRecordFailureOutcome = false;
    await context.audit.completeCritical(c, auditIntent, {
      metadata: { event: "provider_credential_installation_canceled" },
    });
    return { connection: projectConnection(result) };
  } catch (error) {
    if (canRecordFailureOutcome) {
      await context.audit.completeCritical(c, auditIntent, {
        status: "failure",
        metadata: { event: "provider_credential_installation_cancellation_failed" },
      });
    }
    throw error;
  }
}

function createInstallationContext(c: Context<{ Bindings: Env }>): InstallationContext {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  if (auth.authType === "api_key" || !auth.userId) {
    throw internalError();
  }
  const db = getDb(c.env);
  return {
    c,
    db,
    store: new ProviderCredentialStore(db),
    audit: new AuditService(db),
    organizationId: auth.organizationId,
    projectId,
    userId: auth.userId,
  };
}

async function loadInstallation(
  context: InstallationContext,
  connectionId: string
): Promise<LoadedInstallation> {
  try {
    const [target, nowMs] = await Promise.all([
      context.store.findInstallationConnection(
        context.organizationId,
        context.projectId,
        connectionId
      ),
      context.store.getDatabaseNowMs(),
    ]);
    if (!target) {
      throw notFound("Custody Connection");
    }
    const admission = await admitByokCustodySetup(
      context.c.env,
      context.db,
      { organizationId: context.organizationId, projectId: context.projectId },
      target.provider
    );
    return {
      target,
      admission,
      decisions: decideInstallation(installationFactsFromConnection(target, nowMs, admission)),
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw internalError();
  }
}

function projectConnection(loaded: LoadedInstallation): SafeInstallationConnection {
  const walletLabel = getPendingWalletLabel(loaded.target.setup_metadata);
  return {
    id: loaded.target.id,
    provider: loaded.target.provider,
    label: loaded.target.credential_label,
    status: loaded.target.status,
    completion: projectCompletion(loaded),
    ...(walletLabel ? { walletLabel } : {}),
    canComplete: loaded.decisions.complete.kind === "execute",
    canReplaceCredentials: loaded.decisions.replace.kind === "execute",
    canCancel: loaded.decisions.cancel.kind === "execute",
  };
}

function projectCompletion(loaded: LoadedInstallation): SafeCompletion | null {
  const status = loaded.decisions.projectedCompletionStatus;
  const attemptedAt = loaded.target.last_check_at;
  if (!status || !attemptedAt) {
    return null;
  }
  const code = safeFailureCode(loaded.target.last_check_failure_code);
  return { status, attemptedAt, ...(code ? { code } : {}) };
}

function safeFailureCode(value: string | null): CompletionFailureCode | undefined {
  return value === "invalid_credentials" ||
    value === "provider_response_unknown" ||
    value === "provider_account_already_connected" ||
    value === "wallet_conflict"
    ? value
    : undefined;
}

function completionResult(loaded: LoadedInstallation): ProviderCredentialCompletionResult {
  const completion = projectCompletion(loaded);
  if (
    !completion ||
    (completion.status !== "success" &&
      completion.status !== "failed" &&
      completion.status !== "retry_unknown")
  ) {
    throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
  }
  return {
    providerCredential: mapSafeCredential(loaded.target),
    connectionId: loaded.target.id,
    completion,
  };
}

function mapSafeCredential(target: InstallationConnectionState): SafeProviderCredential {
  const metadata = parsePostgresJsonOr<Record<string, unknown>>(
    target.credential_display_metadata,
    {}
  );
  const appIdSuffix = typeof metadata.appIdSuffix === "string" ? metadata.appIdSuffix : undefined;
  return {
    id: target.provider_credential_id,
    provider: target.provider,
    label: target.credential_label,
    scope: target.credential_scope,
    projectId: target.credential_project_id,
    status: target.credential_status,
    createdAt: target.credential_created_at,
    displayMetadata: {
      appIdSuffix,
      apiKeySuffix: typeof metadata.apiKeySuffix === "string" ? metadata.apiKeySuffix : undefined,
      primaryVaultId:
        typeof metadata.primaryVaultId === "string" ? metadata.primaryVaultId : undefined,
    },
  };
}

function installationConflict(reason?: InstallationConflictReason): AppError {
  return conflict(INSTALLATION_UNAVAILABLE_MESSAGE, reason ? { reason } : undefined);
}

function createPersistedSecretStore(
  env: Env,
  backend: InstallationConnectionState["credential_storage_backend"]
): CredentialSecretStore {
  try {
    return credentialSecretStore.createCredentialSecretStore(env, backend);
  } catch {
    throw internalError();
  }
}

/**
 * The credential reference an installation's requests go out under, and the provider-account
 * fields its fingerprint and checks need. A Fireblocks Connection holds its vault; a Privy app id
 * is held only in the stored payload, which is read for it and its secret dropped here.
 */
interface InstallationCredential {
  credential: CustodyCredential;
  account: ByokAccountFields;
}

async function readByokCredential(
  store: CredentialSecretStore,
  organizationId: string,
  row: InstallationConnectionState
): Promise<InstallationCredential> {
  const credential = byokCredentialRef({
    storageBackend: row.credential_storage_backend,
    secretVersionRef: row.credential_secret_version_ref,
  });
  switch (row.provider) {
    case "fireblocks":
      if (row.fireblocks_vault_account_id === null) throw internalError();
      return {
        credential,
        account: { provider: "fireblocks", vaultAccountId: row.fireblocks_vault_account_id },
      };
    case "privy":
      break;
    default: {
      const unhandled: never = row.provider;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
  let payload: CredentialSecretPayload;
  try {
    payload = await store.read({ orgId: organizationId, stored: toStoredCredentialSecret(row) });
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "UPSTREAM_ERROR") {
      throw providerUnavailable("Credential storage is temporarily unavailable");
    }
    throw internalError();
  }

  return { credential, account: byokAccountFields(parseByokCredential(row.provider, payload)) };
}

function toStoredCredentialSecret(row: InstallationConnectionState): StoredCredentialSecret {
  return {
    storageBackend: row.credential_storage_backend,
    secretRef: row.credential_secret_ref ?? undefined,
    secretVersionRef: row.credential_secret_version_ref ?? undefined,
    encryptedSecretPayload: row.credential_encrypted_secret_payload ?? undefined,
  };
}

async function verifySelectedFireblocksVaults(
  context: InstallationContext,
  target: InstallationConnectionState,
  credential: CustodyCredential,
  account: Extract<ByokAccountFields, { provider: "fireblocks" }>,
  primaryWallet: ProvisionPrivyResult
): Promise<ProviderOutcome> {
  const selectedIds = getPendingFireblocksVaultIds(target.setup_metadata);
  const imported: Array<ProvisionPrivyResult & { label?: string }> = [];
  if (selectedIds) {
    if (!selectedIds.includes(account.vaultAccountId))
      return { kind: "failed", code: "invalid_credentials" };
    const sender = await providerCheckSender(context.c.env, { provider: "fireblocks", credential });
    // Only selected vaults are read; each address is verified once.
    for (const id of selectedIds) {
      try {
        const vault = await getFireblocksVault(sender, id);
        if (!vault.hasSolanaWallet) return { kind: "failed", code: "invalid_credentials" };
        const verified =
          id === account.vaultAccountId
            ? { status: "success" as const, wallet: primaryWallet }
            : await checkByokCredential(context.c.env, credential, {
                ...account,
                vaultAccountId: id,
              });
        if (verified.status !== "success" || !verified.wallet)
          return verified.status === "failed"
            ? { kind: "failed", code: "invalid_credentials" }
            : { kind: "retry_unknown" };
        imported.push({ ...verified.wallet, label: vault.name.slice(0, 100) });
      } catch (error) {
        return providerErrorOutcome(error);
      }
    }
    const duplicate = await context.db.queryOne<{ id: string }>(
      `SELECT w.id FROM custody_wallets w JOIN custody_connections c ON c.id = w.custody_connection_id
       WHERE c.organization_id = ? AND c.project_id = ? AND c.provider = 'fireblocks'
         AND c.id <> ? AND w.status = 'active'
         AND w.public_key IN (SELECT jsonb_array_elements_text(CAST(? AS jsonb))) LIMIT 1`,
      [
        context.organizationId,
        context.projectId,
        target.id,
        JSON.stringify(imported.map((wallet) => wallet.address)),
      ]
    );
    if (duplicate) return { kind: "failed", code: "provider_account_already_connected" };
  }

  return {
    kind: "success",
    wallet: imported.find((wallet) => wallet.walletId === primaryWallet.walletId) ?? primaryWallet,
    additionalWallets: imported.filter((wallet) => wallet.walletId !== primaryWallet.walletId),
  };
}

async function completeFireblocksInstallation(
  context: InstallationContext,
  target: InstallationConnectionState,
  credential: CustodyCredential,
  account: Extract<ByokAccountFields, { provider: "fireblocks" }>,
  leaseToken: string
): Promise<ProviderOutcome> {
  const checked = await checkByokCredential(context.c.env, credential, account);
  if (checked.status !== "success")
    return checked.status === "failed"
      ? { kind: "failed", code: "invalid_credentials" }
      : { kind: "retry_unknown" };
  if (!checked.wallet) return { kind: "retry_unknown" };
  const imported = await verifySelectedFireblocksVaults(
    context,
    target,
    credential,
    account,
    checked.wallet
  );
  if (imported.kind !== "success") return imported;
  if (
    target.provider_account_fingerprint &&
    target.provider_account_fingerprint !== checked.fingerprint
  )
    return { kind: "failed", code: "wallet_conflict" };
  if (!target.provider_account_fingerprint) {
    try {
      if (
        !(await context.store.reserveProviderAccountFingerprint({
          connectionId: target.id,
          providerCredentialId: target.provider_credential_id,
          leaseToken,
          fingerprint: checked.fingerprint,
        }))
      ) {
        const current = await loadInstallation(context, target.id);
        if (current.decisions.complete.kind === "replay")
          return { kind: "replay", installation: current };
        throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
      }
    } catch (error) {
      if (!isPostgresUniqueViolation(error)) throw error;
      return { kind: "failed", code: "provider_account_already_connected" };
    }
  }
  return imported;
}

async function executeCompletionMode(
  context: InstallationContext,
  target: InstallationConnectionState,
  { credential, account }: InstallationCredential,
  leaseToken: string,
  mode: "full" | "reconcile_only"
): Promise<ProviderOutcome> {
  if (account.provider === "fireblocks")
    return completeFireblocksInstallation(context, target, credential, account, leaseToken);
  const externalId = `sdp_${target.id}`;
  const fingerprint = await getPrivyProviderAccountFingerprint(account.appId);
  if (target.provider_account_fingerprint && target.provider_account_fingerprint !== fingerprint) {
    return { kind: "failed", code: "wallet_conflict" };
  }
  const sender = await providerCheckSender(context.c.env, { provider: "privy", credential });
  if (mode === "reconcile_only") {
    return lookupProviderWallet(externalId, sender);
  }

  const validation = await checkPrivyCredential(sender);
  if (validation !== "success") {
    return validation === "failed"
      ? { kind: "failed", code: "invalid_credentials" }
      : { kind: "retry_unknown" };
  }

  if (!target.provider_account_fingerprint) {
    try {
      const reserved = await context.store.reserveProviderAccountFingerprint({
        connectionId: target.id,
        providerCredentialId: target.provider_credential_id,
        leaseToken,
        fingerprint,
      });
      if (!reserved) {
        const current = await loadInstallation(context, target.id);
        if (current.decisions.complete.kind === "replay") {
          return { kind: "replay", installation: current };
        }
        throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
      }
    } catch (error) {
      if (!isPostgresUniqueViolation(error)) {
        throw error;
      }
      return { kind: "failed", code: "provider_account_already_connected" };
    }
  }

  try {
    const wallet = await createWalletWithCredential(
      context.c.env,
      { provider: "privy", credential },
      {
        organizationId: context.organizationId,
        projectId: context.projectId,
        idempotencyKey: `sdp_install_${target.id}`,
        externalId,
        displayName: `sdp-${context.projectId}`,
        label: null,
      },
      "byok"
    );
    return { kind: "success", wallet };
  } catch (error) {
    return providerErrorOutcome(error);
  }
}

async function lookupProviderWallet(externalId: string, sender: Sender): Promise<ProviderOutcome> {
  try {
    const wallet = await findPrivyWalletByExternalId(sender, externalId);
    return wallet
      ? {
          kind: "success",
          wallet: { walletId: normalizePrivyWalletId(wallet.walletId), address: wallet.address },
        }
      : { kind: "retry_unknown" };
  } catch (error) {
    return providerErrorOutcome(error);
  }
}

function providerErrorOutcome(error: unknown): ProviderOutcome {
  if (error instanceof SigningError && error.code === "PROVIDER_CREDENTIAL_INVALID") {
    return { kind: "failed", code: "invalid_credentials" };
  }
  if (error instanceof SigningError && error.code === "CONFLICT") {
    return { kind: "failed", code: "wallet_conflict" };
  }
  return { kind: "retry_unknown" };
}

async function acquireCompletionLease(
  context: InstallationContext,
  target: InstallationConnectionState
): Promise<string | null> {
  return context.store.acquireInstallationLease({
    connectionId: target.id,
    providerCredentialId: target.provider_credential_id,
    expectedStatus: target.status as "pending" | "checking",
    expectedLastCheckStatus: target.last_check_status,
    expectedLastCheckAt: target.last_check_at,
  });
}

async function persistSuccess(
  context: InstallationContext,
  target: InstallationConnectionState,
  leaseToken: string,
  wallet: ProvisionPrivyResult & { label?: string },
  additionalWallets?: Array<ProvisionPrivyResult & { label?: string }>
): Promise<LoadedInstallation | null> {
  try {
    await context.db.transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      if (!(await store.lockProject(context.organizationId, context.projectId))) {
        throw new Error("Project disappeared during installation success persistence");
      }
      const updated = await store.recordInstallationSuccess({
        providerCredentialId: target.provider_credential_id,
        connectionId: target.id,
        leaseToken,
        providerWalletId: wallet.walletId,
        publicKey: wallet.address,
        label: getPendingWalletLabel(target.setup_metadata) ?? wallet.label,
        additionalWallets,
      });
      if (!updated) throw new Error("Installation Credential changed during success persistence");
    });
    return null;
  } catch {
    const current = await loadInstallation(context, target.id);
    if (current.decisions.complete.kind === "replay") return current;
    throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
  }
}

async function persistRetryUnknown(
  context: InstallationContext,
  target: InstallationConnectionState,
  leaseToken: string
): Promise<LoadedInstallation | null> {
  if (
    await context.store.recordInstallationRetryUnknown({
      providerCredentialId: target.provider_credential_id,
      connectionId: target.id,
      leaseToken,
    })
  ) {
    return null;
  }
  const current = await loadInstallation(context, target.id);
  if (current.decisions.complete.kind === "replay") return current;
  throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
}

async function persistFailure(
  context: InstallationContext,
  target: InstallationConnectionState,
  leaseToken: string,
  failureCode: "invalid_credentials" | "provider_account_already_connected" | "wallet_conflict"
): Promise<LoadedInstallation | null> {
  const updated = await context.db.transaction(async (tx) => {
    const row = await new ProviderCredentialStore(tx).recordInstallationFailure({
      providerCredentialId: target.provider_credential_id,
      connectionId: target.id,
      leaseToken,
      failureCode,
    });
    if (!row) {
      return row;
    }
    // Recorded WITH the failure, not after it: this commit is what makes the
    // stored version garbage, so the obligation to destroy it has to become
    // true at the same instant. Queuing after the commit leaves a window in
    // which a lost worker takes the only knowledge that the version needs
    // destroying with it, and the tenant's credential stays readable in the
    // backend with nothing that would ever retry. Same ordering as rotation
    // and deactivation. The destroy below clears this row on success.
    await queueOrphanedSecretVersion(
      tx,
      retirementContext(target),
      storedSecretRef(target),
      "orphaned by a rejected custody installation"
    );
    return row;
  });
  if (!updated) {
    const current = await loadInstallation(context, target.id);
    if (current.decisions.complete.kind === "replay") return current;
    throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
  }
  await destroyGcpVersionBestEffort(context.c, target);
  return null;
}

async function resolveCompletionRace(
  context: InstallationContext,
  connectionId: string
): Promise<ProviderCredentialCompletionResult> {
  const current = await loadInstallation(context, connectionId);
  if (current.decisions.complete.kind === "replay") {
    return completionResult(current);
  }
  if (current.decisions.complete.kind === "conflict") {
    throw installationConflict(current.decisions.complete.reason);
  }
  if (current.decisions.complete.kind === "disabled") {
    throw refuseCustodySetup(current.decisions.complete.refusal);
  }
  throw conflict(INSTALLATION_UNAVAILABLE_MESSAGE);
}

async function completeInstallationAudit(
  context: InstallationContext,
  intent: AuditIntent,
  outcome: Exclude<ProviderOutcome, { kind: "replay" }>,
  target: InstallationConnectionState,
  cluster: SolanaCluster
): Promise<void> {
  const failureCode =
    outcome.kind === "failed"
      ? outcome.code
      : outcome.kind === "retry_unknown"
        ? "provider_response_unknown"
        : undefined;
  logEvent(outcome.kind === "success" ? "info" : "warn", {
    event: "sdp_api_provider_credential_installation_completed",
    provider: target.provider,
    cluster,
    outcome: outcome.kind,
    failure_code: failureCode,
    organization_id: context.organizationId,
    project_id: context.projectId,
    provider_credential_id: target.provider_credential_id,
    connection_id: target.id,
    request_id: context.c.get("requestId"),
  });
  await context.audit.completeCritical(context.c, intent, {
    status: outcome.kind === "success" ? "success" : "failure",
    metadata: {
      event: "provider_credential_installation_completed",
      completionStatus: outcome.kind,
      ...(failureCode ? { failureCode } : {}),
    },
  });
}

async function completeInstallationCriticalNoop(
  context: InstallationContext,
  intent: AuditIntent,
  event: string
): Promise<void> {
  await context.audit.completeCritical(context.c, intent, {
    action: "maintenance",
    resourceType: "audit_ledger",
    resourceId: intent.id,
    metadata: { event },
  });
}

// Destroys the rejected installation's stored credential version durably: a
// destroy (or store construction) failure is recorded on the retirement queue
// for the sweeper instead of only logged — a log line alone left the tenant's
// credential readable in Secret Manager with nothing that would ever retry.
async function destroyGcpVersionBestEffort(
  c: Context<{ Bindings: Env }>,
  credential: InstallationConnectionState
): Promise<void> {
  await destroySecretVersion(c.env, storedSecretRef(credential), retirementContext(credential));
}

/** The stored version this connection points at, in retirement-store shape. */
function storedSecretRef(credential: InstallationConnectionState) {
  return {
    storageBackend: credential.credential_storage_backend,
    secretRef: credential.credential_secret_ref ?? undefined,
    secretVersionRef: credential.credential_secret_version_ref ?? undefined,
  };
}

/** Who the retirement belongs to, for the queue row and the orphan-risk log. */
function retirementContext(credential: InstallationConnectionState) {
  return {
    provider: credential.provider,
    orgId: credential.organization_id,
    sourceId: credential.provider_credential_id,
  };
}
