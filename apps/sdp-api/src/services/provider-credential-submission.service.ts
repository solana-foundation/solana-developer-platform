import { hashString } from "@sdp/payments/hash";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { ByokCustodyProvider } from "@sdp/types/custody";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { Context } from "hono";
import { type DatabaseClient, getDb } from "@/db/client";
import { isPostgresUniqueViolation, parsePostgresJsonOr } from "@/db/postgres-utils";
import { getAuth, requireProjectId } from "@/lib/auth";
import { AppError, conflict, internalError, notFound, providerUnavailable } from "@/lib/errors";
import { normalizeForFingerprint, resolveIdempotencyReplay } from "@/lib/idempotency";
import { requireEnv } from "@/lib/runtime-env";
import { enforceMeteredQuota } from "@/middleware/metered-quota";
import { getLogger } from "@/runtime/logger";
import { describeError, logEvent } from "@/runtime/money-path-events";
import { type AuditIntent, AuditService } from "@/services/audit.service";
import * as credentialSecretStore from "@/services/credential-secret-store";
import {
  CredentialSecretStoreError,
  type StoredCredentialSecret,
} from "@/services/credential-secret-store";
import {
  type ByokRegistration,
  credentialDisplayMetadata,
  credentialFingerprint,
} from "@/services/custody/byok-credential";
import {
  type RegistrationContainer,
  type RegistrationSecret,
  registrationContainer,
  resolveRegistrationSecret,
  retireFireblocksCsr,
  storeRegistrationSecret,
} from "@/services/custody/fireblocks-registration.service";
import { PrivyCheckError, privyCredentialRefusal } from "@/services/custody/privy-credential";
import {
  admitByokCustodySetup,
  refuseCustodySetup,
} from "@/services/provider-availability.service";
import {
  abandonRefusedCredential,
  assertCredentialCreationSettled,
  recoverCredentialCreation,
} from "@/services/provider-credential-creation";
import {
  decideInstallation,
  type InstallationConflictReason,
  installationFactsFromConnection,
} from "@/services/provider-credential-installation";
import type { CustodyCredentialSetup } from "@/services/provider-setup-registry";
import {
  type ProjectConnectionState,
  type ProviderCredentialRow,
  ProviderCredentialStore,
} from "@/services/stores/provider-credential.store";
import type { Env } from "@/types/env";

const PRIVY_PREFLIGHT_QUOTA = { name: "privy-credential-preflight", actorMax: 5, orgMax: 20 };
const UNFINISHED_INSTALLATION_MESSAGE =
  "A custody installation is already in progress for this project";
const REPLACEMENT_CONFLICT_MESSAGE = "Custody Connection cannot accept replacement credentials";

type SubmitByokCredentialInput = CustodyCredentialSetup;

export interface SafeProviderCredential {
  id: string;
  /** Widened alongside ProviderCredentialRow: Helius Rings connections store credentials here too. */
  provider: string;
  label: string;
  scope: "organization" | "project";
  projectId: string | null;
  status: ProviderCredentialRow["status"];
  createdAt: string;
  displayMetadata: { appIdSuffix?: string; apiKeySuffix?: string; primaryVaultId?: string };
}

export interface ProviderCredentialSubmissionResult {
  providerCredential: SafeProviderCredential;
  connectionId: string;
}

type SetupPlan =
  | { kind: "fresh" }
  | {
      kind: "replacement";
      connection: ProjectConnectionState;
      currentCredential: ProviderCredentialRow;
    };

type TransactionResult =
  | { kind: "committed"; result: ProviderCredentialSubmissionResult }
  | { kind: "replay"; result: ProviderCredentialSubmissionResult };

type CompensationOutcome = "not_required" | "deferred";

type SubmissionAuditBase = {
  organizationId: string;
  userId: string;
  provider: ByokCustodyProvider;
  scope: "organization" | "project";
};

interface SubmissionContext {
  c: Context<{ Bindings: Env }>;
  input: SubmitByokCredentialInput;
  idempotencyKey: string;
  organizationId: string;
  projectId: string;
  cluster: SolanaCluster;
  userId: string;
  db: DatabaseClient;
  store: ProviderCredentialStore;
  audit: AuditService;
  auditBase: SubmissionAuditBase;
  replacementConnectionId: string | null;
}

interface PreparedSubmission extends SubmissionContext {
  fingerprint: string;
  preflightPlan: SetupPlan;
  registration: RegistrationSecret;
}

interface PersistedSubmission extends PreparedSubmission {
  providerCredentialId: string;
  connectionId: string;
  stored: StoredCredentialSecret;
  container: RegistrationContainer;
}

class SetupConflict extends Error {
  constructor(
    readonly reason?: InstallationConflictReason,
    readonly connectionId?: string
  ) {
    super(
      reason === "unfinished_installation_exists"
        ? UNFINISHED_INSTALLATION_MESSAGE
        : REPLACEMENT_CONFLICT_MESSAGE
    );
  }
}

class SubmissionOutcomeUnknown extends Error {
  constructor(readonly responseError: unknown) {
    super("Provider credential submission outcome is unknown");
  }
}

export async function submitProviderCredential(
  c: Context<{ Bindings: Env }>,
  input: SubmitByokCredentialInput,
  idempotencyKey: string
): Promise<ProviderCredentialSubmissionResult> {
  const result = await submitProviderCredentialIntent(c, input, idempotencyKey, null);
  await retireFireblocksCsr(c, input.fields, result.providerCredential);
  return result;
}

export async function replaceProviderCredential(
  c: Context<{ Bindings: Env }>,
  connectionId: string,
  input: SubmitByokCredentialInput,
  idempotencyKey: string
): Promise<ProviderCredentialSubmissionResult> {
  const result = await submitProviderCredentialIntent(c, input, idempotencyKey, connectionId);
  await retireFireblocksCsr(c, input.fields, result.providerCredential);
  return result;
}

async function submitProviderCredentialIntent(
  c: Context<{ Bindings: Env }>,
  input: SubmitByokCredentialInput,
  idempotencyKey: string,
  replacementConnectionId: string | null
): Promise<ProviderCredentialSubmissionResult> {
  const context = createSubmissionContext(c, input, idempotencyKey, replacementConnectionId);
  const replay = await loadReplay(context);
  if (replay) {
    const fingerprint = await computeSubmissionFingerprint(context);
    return resolveReplayWithAudit(context, replay, fingerprint);
  }

  const admission = await admitSubmission(context);
  if (admission.kind === "replay") {
    return admission.result;
  }
  const fingerprint = await computeSubmissionFingerprint(context);

  const { credentialLabel: _label, scope: _scope, ...fields } = input.fields;
  const setup = await prepareSetup(context, fingerprint);
  if (setup.kind === "replay") {
    return setup.result;
  }
  if (input.provider === "privy") {
    await enforceMeteredQuota(c, PRIVY_PREFLIGHT_QUOTA);
  }

  const registration = await resolveRegistrationSecret(c, input.provider, fields, idempotencyKey);
  return persistPreparedSubmission({
    ...context,
    fingerprint,
    preflightPlan: setup.plan,
    registration,
  });
}

function createSubmissionContext(
  c: Context<{ Bindings: Env }>,
  input: SubmitByokCredentialInput,
  idempotencyKey: string,
  replacementConnectionId: string | null
): SubmissionContext {
  const auth = getAuth(c);
  const organizationId = auth.organizationId;
  const projectId = requireProjectId(c);
  const userId = auth.userId;
  if (!userId) {
    throw internalError();
  }

  const db = getDb(c.env);
  const store = new ProviderCredentialStore(db);
  const audit = new AuditService(db);
  const auditBase = {
    organizationId,
    userId,
    provider: input.provider,
    scope: "project",
  } satisfies SubmissionAuditBase;

  return {
    c,
    input,
    idempotencyKey,
    organizationId,
    projectId,
    cluster: currentClusterScope().cluster,
    userId,
    db,
    store,
    audit,
    auditBase,
    replacementConnectionId,
  };
}

async function computeSubmissionFingerprint(context: SubmissionContext): Promise<string> {
  let pepper: string;
  try {
    pepper = requireEnv(
      {
        CREDENTIAL_FINGERPRINT_PEPPER: context.c.env.CREDENTIAL_FINGERPRINT_PEPPER,
      },
      "CREDENTIAL_FINGERPRINT_PEPPER"
    );
  } catch {
    await auditFailure(context.c, context.audit, context.auditBase, {
      reason: "missing_fingerprint_pepper",
    });
    throw internalError();
  }

  try {
    return await buildProviderCredentialSubmissionFingerprint({
      organizationId: context.organizationId,
      projectId: context.projectId,
      input: context.input,
      pepper,
      replacementConnectionId: context.replacementConnectionId,
    });
  } catch {
    await auditFailure(context.c, context.audit, context.auditBase, {
      reason: "fingerprint_failed",
    });
    throw internalError();
  }
}

async function loadReplay(context: SubmissionContext): Promise<ProviderCredentialRow | null> {
  try {
    return await context.store.findReplayByKey(context.organizationId, context.idempotencyKey);
  } catch {
    await auditFailure(context.c, context.audit, context.auditBase, {
      reason: "database_failure",
    });
    throw internalError();
  }
}

/**
 * Admits a BYOK submission under the custody setup rule for the request's
 * project, or serves the idempotent replay a refused retry is entitled to. A
 * first submission that is not admitted gets the rule's refusal.
 *
 * @param context - The submission being admitted.
 * @returns `admitted`, or the replayed result of an earlier identical submission.
 * @throws 403 `FORBIDDEN` naming the failed custody setup check when there is no replay.
 */
async function admitSubmission(
  context: SubmissionContext
): Promise<{ kind: "admitted" } | { kind: "replay"; result: ProviderCredentialSubmissionResult }> {
  const admission = await admitByokCustodySetup(
    context.c.env,
    context.db,
    { organizationId: context.organizationId, projectId: context.projectId },
    context.input.provider
  );
  if (admission.admitted) {
    return { kind: "admitted" };
  }

  const replay = await loadReplay(context);
  if (replay) {
    return {
      kind: "replay",
      result: await resolveReplayWithAudit(
        context,
        replay,
        await computeSubmissionFingerprint(context)
      ),
    };
  }
  throw refuseCustodySetup(admission);
}

async function prepareSetup(
  context: SubmissionContext,
  fingerprint: string
): Promise<
  { kind: "plan"; plan: SetupPlan } | { kind: "replay"; result: ProviderCredentialSubmissionResult }
> {
  try {
    return {
      kind: "plan",
      plan: await classifySetup(context),
    };
  } catch (error) {
    if (error instanceof SetupConflict) {
      const lateReplay = await resolveLateReplay({
        ...context,
        fingerprint,
      });
      if (lateReplay) {
        return { kind: "replay", result: lateReplay };
      }
      await auditFailure(context.c, context.audit, context.auditBase, {
        reason: "setup_conflict",
        connectionId: error.connectionId,
      });
      throw setupConflictResponse(error);
    }
    if (error instanceof AppError) {
      throw error;
    }
    await auditFailure(context.c, context.audit, context.auditBase, {
      reason: "database_failure",
    });
    throw internalError();
  }
}

async function persistPreparedSubmission(
  prepared: PreparedSubmission
): Promise<ProviderCredentialSubmissionResult> {
  const container = await registrationContainer(prepared.registration, async () =>
    prepared.preflightPlan.kind === "replacement"
      ? prepared.store.findGcpContainerRef(
          prepared.organizationId,
          prepared.preflightPlan.currentCredential.id
        )
      : null
  );
  const providerCredentialId = container.credentialId;
  const connectionId =
    prepared.preflightPlan.kind === "replacement"
      ? prepared.preflightPlan.connection.id
      : `cconn_${crypto.randomUUID()}`;
  const auditIntent = await prepared.audit.beginCritical(prepared.c, {
    organizationId: prepared.organizationId,
    userId: prepared.userId,
    action: "submit",
    resourceType: "provider_credential",
    resourceId: providerCredentialId,
    metadata: {
      event: "provider_credential_submission_started",
      provider: prepared.input.provider,
      scope: "project",
      connectionId,
    },
  });

  try {
    const stored =
      container.existingSecretRef === null
        ? await prepareSubmissionSecret(prepared, providerCredentialId, connectionId)
        : { storageBackend: "gcp_secret_manager" as const, secretRef: container.existingSecretRef };

    const transaction = await commitSubmission({
      ...prepared,
      providerCredentialId,
      connectionId,
      stored,
      container,
    });

    if (transaction.kind === "committed") {
      logEvent("info", {
        event: "sdp_api_provider_credential_submitted",
        provider: prepared.input.provider,
        cluster: prepared.cluster,
        setup: prepared.preflightPlan.kind,
        organization_id: prepared.organizationId,
        project_id: prepared.projectId,
        provider_credential_id: transaction.result.providerCredential.id,
        connection_id: transaction.result.connectionId,
        request_id: prepared.c.get("requestId"),
      });
      await prepared.audit.completeCritical(prepared.c, auditIntent, {
        metadata: {
          event: "provider_credential_submitted",
          storageBackend: stored.storageBackend,
          credentialStatus: transaction.result.providerCredential.status,
        },
      });
    } else {
      await closeSubmissionAuditIntent(
        prepared,
        auditIntent,
        "provider_credential_submission_replayed"
      );
    }
    return transaction.result;
  } catch (error) {
    if (error instanceof SubmissionOutcomeUnknown) {
      throw error.responseError;
    }
    await closeSubmissionAuditIntent(
      prepared,
      auditIntent,
      "provider_credential_submission_failed",
      "failure"
    );
    throw error;
  }
}

async function closeSubmissionAuditIntent(
  context: Pick<SubmissionContext, "c" | "audit">,
  intent: AuditIntent,
  event: string,
  status: "success" | "failure" = "success"
): Promise<void> {
  await context.audit.completeCritical(context.c, intent, {
    action: "maintenance",
    resourceType: "audit_ledger",
    resourceId: intent.id,
    status,
    metadata: { event },
  });
}

async function prepareSubmissionSecret(
  context: SubmissionContext,
  providerCredentialId: string,
  connectionId: string
): Promise<StoredCredentialSecret> {
  try {
    return credentialSecretStore.prepareGcpCredentialSecret(context.c.env, providerCredentialId);
  } catch {
    await auditFailure(context.c, context.audit, context.auditBase, {
      reason: "secret_store_configuration",
      resourceId: providerCredentialId,
      connectionId,
    });
    throw internalError();
  }
}

async function writeSubmissionSecret(
  submission: PersistedSubmission
): Promise<StoredCredentialSecret> {
  const { secretRef } = submission.stored;
  if (!secretRef) throw internalError();
  try {
    const secretVersionRef = await storeRegistrationSecret(
      submission.c.env,
      submission.registration,
      submission.container,
      secretRef
    );
    return { storageBackend: "gcp_secret_manager", secretRef, secretVersionRef };
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "UPSTREAM_ERROR") {
      logOrphanRisk({
        provider: submission.input.provider,
        providerCredentialId: submission.providerCredentialId,
        storageBackend: "gcp_secret_manager",
        requestId: submission.c.get("requestId"),
        reason: "secret_write_outcome_unknown",
        cause: error,
      });
      throw new SubmissionOutcomeUnknown(
        providerUnavailable("Credential storage is temporarily unavailable")
      );
    }
    if (!(error instanceof CredentialSecretStoreError) && !(error instanceof AppError)) {
      logOrphanRisk({
        provider: submission.input.provider,
        providerCredentialId: submission.providerCredentialId,
        storageBackend: "gcp_secret_manager",
        requestId: submission.c.get("requestId"),
        reason: "secret_write_failed",
        cause: error,
      });
    }
    await auditFailure(submission.c, submission.audit, submission.auditBase, {
      reason: "secret_store_failure",
      resourceId: submission.providerCredentialId,
      connectionId: submission.connectionId,
      storageBackend: "gcp_secret_manager",
    });
    throw internalError();
  }
}

async function submissionRefusal(
  submission: PersistedSubmission,
  stored: StoredCredentialSecret
): Promise<AppError | null> {
  switch (submission.registration.provider) {
    case "privy":
      if (!stored.secretVersionRef) throw internalError();
      return privyCredentialRefusal(submission.c.env, stored.secretVersionRef);
    case "fireblocks":
      return null;
    default: {
      const unhandled: never = submission.registration;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function refuseSubmission(
  submission: PersistedSubmission,
  stored: StoredCredentialSecret,
  refusal: AppError
): Promise<never> {
  const outcome = await abandonRefusedCredential(
    submission.c,
    submission.organizationId,
    submission.providerCredentialId,
    submission.input.provider,
    stored
  );
  switch (outcome) {
    case "abandoned":
      await auditFailure(submission.c, submission.audit, submission.auditBase, {
        reason: "provider_preflight_refused",
        resourceId: submission.providerCredentialId,
        connectionId: submission.connectionId,
        storageBackend: "gcp_secret_manager",
      });
      throw refusal;
    case "unknown":
      throw new SubmissionOutcomeUnknown(
        providerUnavailable("Credential creation outcome is temporarily unknown")
      );
    default: {
      const unhandled: never = outcome;
      throw new Error(`Unhandled credential refusal outcome: ${String(unhandled)}`);
    }
  }
}

async function commitSubmission(submission: PersistedSubmission): Promise<TransactionResult> {
  let transactionResult: TransactionResult | { kind: "reserved" };
  try {
    transactionResult = await runSubmissionTransaction(submission, "reserve");
  } catch (error) {
    return recoverTransactionFailure(submission, error);
  }
  if (transactionResult.kind !== "reserved") return transactionResult;

  let stored: StoredCredentialSecret | undefined;
  let refusal: AppError | null;
  try {
    stored = await writeSubmissionSecret(submission);
    if (!stored.secretRef || !stored.secretVersionRef) throw internalError();
    refusal = await submissionRefusal(submission, stored);
    if (refusal === null) {
      const finalized = await runSubmissionTransaction({ ...submission, stored }, "finalize");
      if (finalized.kind === "reserved") throw internalError();
      return finalized;
    }
  } catch (error) {
    const recovered = await recoverCredentialCreation(
      submission.c,
      submission.organizationId,
      submission.providerCredentialId,
      stored
    );
    if (recovered.kind === "adopted") {
      return {
        kind: "committed",
        result: await resolveReplay(submission, recovered.credential, submission.fingerprint),
      };
    }
    if (recovered.kind === "unknown") {
      throw new SubmissionOutcomeUnknown(
        providerUnavailable("Credential creation outcome is temporarily unknown")
      );
    }
    if (error instanceof SubmissionOutcomeUnknown) throw error.responseError;
    if (error instanceof SetupConflict) throw setupConflictResponse(error);
    if (error instanceof AppError) throw error;
    await auditFailure(submission.c, submission.audit, submission.auditBase, {
      reason: error instanceof PrivyCheckError ? "provider_check_failed" : "database_failure",
      resourceId: submission.providerCredentialId,
      storageBackend: "gcp_secret_manager",
      compensationOutcome: "deferred",
    });
    throw internalError();
  }
  return refuseSubmission(submission, stored, refusal);
}

async function runSubmissionTransaction(
  submission: PersistedSubmission,
  phase: "reserve" | "finalize"
): Promise<TransactionResult | { kind: "reserved" }> {
  return submission.db.transaction(async (tx) => {
    const txStore = new ProviderCredentialStore(tx);
    if (!(await txStore.lockProject(submission.organizationId, submission.projectId))) {
      throw new Error("Project disappeared during credential submission");
    }

    const concurrentReplay = await txStore.findReplayByKey(
      submission.organizationId,
      submission.idempotencyKey
    );
    if (
      concurrentReplay &&
      !(
        phase === "finalize" &&
        concurrentReplay.id === submission.providerCredentialId &&
        concurrentReplay.status === "creating"
      )
    ) {
      return {
        kind: "replay",
        result: await resolveReplay(
          { ...submission, store: txStore },
          concurrentReplay,
          submission.fingerprint
        ),
      };
    }

    const lockedPlan = await classifySetup(
      { ...submission, store: txStore },
      true,
      phase === "finalize" ? submission.providerCredentialId : undefined
    );
    assertSameSetupPlan(submission.preflightPlan, lockedPlan);

    const providerCredential =
      phase === "finalize"
        ? await txStore.finalizeCredentialCreation({
            organizationId: submission.organizationId,
            credentialId: submission.providerCredentialId,
            secretRef: submission.stored.secretRef ?? "",
            secretVersionRef: submission.stored.secretVersionRef ?? "",
          })
        : await insertSubmissionCredential(txStore, submission, lockedPlan);
    if (!providerCredential)
      throw conflict("Credential creation was cancelled; start a new attempt");
    if (phase === "reserve") return { kind: "reserved" };
    await persistConnection(txStore, submission, lockedPlan, providerCredential);

    return {
      kind: "committed",
      result: mapSubmissionResult(providerCredential, submission.connectionId),
    };
  });
}

async function insertSubmissionCredential(
  store: ProviderCredentialStore,
  submission: PersistedSubmission,
  plan: SetupPlan
): Promise<ProviderCredentialRow> {
  const registration: ByokRegistration = submission.input;
  return store.insertCredential({
    id: submission.providerCredentialId,
    organizationId: submission.organizationId,
    projectId: submission.projectId,
    provider: submission.input.provider,
    label: submission.input.fields.credentialLabel,
    scope: "project",
    source: "stored",
    stored: submission.stored,
    displayMetadata: credentialDisplayMetadata(registration),
    credentialFingerprint: await credentialFingerprint(registration),
    version:
      plan.kind === "replacement"
        ? await store.nextCredentialVersion(submission.organizationId, plan.currentCredential.id)
        : 1,
    rotatedFromId: plan.kind === "replacement" ? plan.currentCredential.id : null,
    idempotencyKey: submission.idempotencyKey,
    idempotencyFingerprint: submission.fingerprint,
    createdBy: submission.userId,
    status: "creating",
    ownsGcpContainer: submission.container.existingSecretRef === null,
  });
}

async function persistConnection(
  store: ProviderCredentialStore,
  submission: PersistedSubmission,
  lockedPlan: SetupPlan,
  providerCredential: ProviderCredentialRow
): Promise<void> {
  if (lockedPlan.kind !== "replacement") {
    await store.insertConnection({
      id: submission.connectionId,
      organizationId: submission.organizationId,
      projectId: submission.projectId,
      provider: submission.input.provider,
      providerCredentialId: submission.providerCredentialId,
      providerCredentialScopeKey: providerCredential.scope_key,
      fireblocksVaultAccountId: connectionVaultAccountId(submission.input),
      requestDelayMs: submission.input.requestDelayMs,
      pendingWalletLabel: submission.input.walletLabel,
      pendingFireblocksVaultIds: selectedVaultIds(submission.input),
      createdBy: submission.userId,
    });
    return;
  }

  const updated = await store.resetFailedConnection({
    id: lockedPlan.connection.id,
    expectedProviderCredentialId: lockedPlan.currentCredential.id,
    providerCredentialId: submission.providerCredentialId,
    providerCredentialScopeKey: providerCredential.scope_key,
    fireblocksVaultAccountId: connectionVaultAccountId(submission.input),
    requestDelayMs: submission.input.requestDelayMs,
    pendingWalletLabel: submission.input.walletLabel,
    pendingFireblocksVaultIds: selectedVaultIds(submission.input),
  });
  if (!updated) {
    throw new SetupConflict(undefined, lockedPlan.connection.id);
  }
}

/** The vault a Fireblocks Connection's credential is checked against; Privy names none. */
function connectionVaultAccountId(input: SubmitByokCredentialInput): string | null {
  switch (input.provider) {
    case "privy":
      return null;
    case "fireblocks":
      return input.fields.vaultAccountId;
    default: {
      const unhandled: never = input;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/** The vaults a Fireblocks setup asked to bring in; Privy selects none. */
function selectedVaultIds(input: SubmitByokCredentialInput): string[] | undefined {
  switch (input.provider) {
    case "privy":
      return undefined;
    case "fireblocks":
      return input.fireblocksVaultAccountIds;
    default: {
      const unhandled: never = input;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function recoverTransactionFailure(
  submission: PersistedSubmission,
  error: unknown
): Promise<TransactionResult> {
  const reconciliation = await reconcileTransactionOutcome(submission);
  if (reconciliation.kind === "found") {
    if (reconciliation.replay.id === submission.providerCredentialId) {
      try {
        const committed = await resolveReplay(
          submission,
          reconciliation.replay,
          submission.fingerprint
        );
        return { kind: "committed", result: committed };
      } catch (replayError) {
        throw new SubmissionOutcomeUnknown(replayError);
      }
    }

    const compensationOutcome = "not_required";
    return {
      kind: "replay",
      result: await resolveReplayWithAudit(
        submission,
        reconciliation.replay,
        submission.fingerprint,
        {
          failureResourceId: submission.providerCredentialId,
          compensationOutcome,
        }
      ),
    };
  }

  if (reconciliation.kind === "unknown") {
    throw new SubmissionOutcomeUnknown(internalError());
  }

  // This transaction precedes every secret write.
  const compensationOutcome = "not_required";

  if (error instanceof SetupConflict) {
    await auditFailure(submission.c, submission.audit, submission.auditBase, {
      reason: "setup_conflict",
      resourceId: submission.providerCredentialId,
      connectionId: error.connectionId ?? submission.connectionId,
      storageBackend: submission.stored.storageBackend,
      compensationOutcome,
    });
    throw setupConflictResponse(error);
  }

  if (error instanceof AppError && error.code === "CONFLICT") {
    await auditFailure(submission.c, submission.audit, submission.auditBase, {
      reason: "idempotency_key_reused",
      resourceId: submission.providerCredentialId,
      connectionId: submission.connectionId,
      storageBackend: submission.stored.storageBackend,
      compensationOutcome,
    });
    throw error;
  }

  if (isUnfinishedInstallationUniqueViolation(error)) {
    const setupError = new SetupConflict("unfinished_installation_exists", submission.connectionId);
    await auditFailure(submission.c, submission.audit, submission.auditBase, {
      reason: "setup_conflict",
      resourceId: submission.providerCredentialId,
      connectionId: submission.connectionId,
      storageBackend: submission.stored.storageBackend,
      compensationOutcome,
    });
    throw setupConflictResponse(setupError);
  }

  await auditFailure(submission.c, submission.audit, submission.auditBase, {
    reason: "database_failure",
    resourceId: submission.providerCredentialId,
    connectionId: submission.connectionId,
    storageBackend: submission.stored.storageBackend,
    compensationOutcome,
  });
  throw internalError();
}

function isUnfinishedInstallationUniqueViolation(error: unknown): boolean {
  return (
    isPostgresUniqueViolation(error) &&
    typeof error === "object" &&
    error !== null &&
    "constraint" in error &&
    [
      "idx_custody_connections_privy_unfinished",
      "idx_custody_connections_fireblocks_unfinished",
    ].includes(String(error.constraint ?? ""))
  );
}

async function reconcileTransactionOutcome(
  submission: PersistedSubmission
): Promise<
  { kind: "found"; replay: ProviderCredentialRow } | { kind: "absent" } | { kind: "unknown" }
> {
  try {
    const replay = await submission.store.findReplayByKey(
      submission.organizationId,
      submission.idempotencyKey
    );
    return replay ? { kind: "found", replay } : { kind: "absent" };
  } catch {
    return { kind: "unknown" };
  }
}

async function buildProviderCredentialSubmissionFingerprint(params: {
  organizationId: string;
  projectId: string;
  input: SubmitByokCredentialInput;
  pepper: string;
  replacementConnectionId?: string | null;
}): Promise<string> {
  const canonical = JSON.stringify(
    normalizeForFingerprint({
      version: 1,
      operation: "provider_credential_submission",
      target: {
        organizationId: params.organizationId,
        projectId: params.projectId,
        ...(params.replacementConnectionId && {
          connectionId: params.replacementConnectionId,
        }),
      },
      provider: params.input.provider,
      requestDelayMs: params.input.requestDelayMs,
      walletLabel: params.input.walletLabel,
      fireblocksVaultAccountIds: selectedVaultIds(params.input),
      fields: params.input.fields,
    })
  );
  return hashString(canonical, params.pepper);
}

async function resolveReplay(
  context: Pick<SubmissionContext, "store" | "organizationId" | "projectId">,
  replay: ProviderCredentialRow,
  fingerprint: string
): Promise<ProviderCredentialSubmissionResult> {
  await resolveIdempotencyReplay(async () => replay, fingerprint);
  assertCredentialCreationSettled(replay);
  const connectionIds = await context.store.findConnectionIdsForCredentialLineage(
    context.organizationId,
    context.projectId,
    replay.id
  );
  if (connectionIds.length !== 1) {
    throw internalError();
  }
  return mapSubmissionResult(replay, connectionIds[0] as string);
}

async function resolveReplayWithAudit(
  context: Pick<
    SubmissionContext,
    "c" | "audit" | "auditBase" | "store" | "organizationId" | "projectId"
  >,
  replay: ProviderCredentialRow,
  fingerprint: string,
  failure?: {
    failureResourceId?: string;
    compensationOutcome?: CompensationOutcome;
  }
): Promise<ProviderCredentialSubmissionResult> {
  try {
    return await resolveReplay(context, replay, fingerprint);
  } catch (error) {
    if (
      error instanceof AppError &&
      error.code === "CONFLICT" &&
      replay.idempotency_fingerprint !== fingerprint
    ) {
      await auditFailure(context.c, context.audit, context.auditBase, {
        reason: "idempotency_key_reused",
        resourceId: failure?.failureResourceId,
        compensationOutcome: failure?.compensationOutcome,
      });
    }
    throw error;
  }
}

async function resolveLateReplay(params: {
  c: Context<{ Bindings: Env }>;
  store: ProviderCredentialStore;
  audit: AuditService;
  auditBase: {
    organizationId: string;
    userId: string;
    provider: ByokCustodyProvider;
    scope: "organization" | "project";
  };
  organizationId: string;
  projectId: string;
  idempotencyKey: string;
  fingerprint: string;
}): Promise<ProviderCredentialSubmissionResult | null> {
  let replay: ProviderCredentialRow | null;
  try {
    replay = await params.store.findReplayByKey(params.organizationId, params.idempotencyKey);
  } catch {
    await auditFailure(params.c, params.audit, params.auditBase, {
      reason: "database_failure",
    });
    throw internalError();
  }
  if (!replay) {
    return null;
  }
  return resolveReplayWithAudit(params, replay, params.fingerprint);
}

async function classifySetup(
  context: Pick<
    SubmissionContext,
    "store" | "organizationId" | "projectId" | "replacementConnectionId" | "input"
  >,
  lock = false,
  creatingCredentialId?: string
): Promise<SetupPlan> {
  const creating = await context.store.findCreatingSubmission(
    context.organizationId,
    context.projectId,
    context.input.provider
  );
  if (creating && creating.id !== creatingCredentialId) {
    throw new SetupConflict(
      "unfinished_installation_exists",
      context.replacementConnectionId ?? undefined
    );
  }
  if (!context.replacementConnectionId) {
    const connections = await context.store.listProjectConnections(
      context.organizationId,
      context.projectId,
      { lock, provider: context.input.provider }
    );
    const unfinished = connections.find(
      (connection) => connection.status === "pending" || connection.status === "checking"
    );
    if (unfinished) {
      throw new SetupConflict("unfinished_installation_exists", unfinished.id);
    }
    return { kind: "fresh" };
  }

  const connection = await context.store.findInstallationConnection(
    context.organizationId,
    context.projectId,
    context.replacementConnectionId,
    { lock, excludedCreatingCredentialId: creatingCredentialId }
  );
  if (!connection || connection.provider !== context.input.provider) {
    throw notFound("Custody Connection");
  }
  const nowMs = await context.store.getDatabaseNowMs();
  // `admitSubmission` admitted this request before any setup is classified.
  const decision = decideInstallation(
    installationFactsFromConnection(connection, nowMs, { admitted: true })
  ).replace;
  if (decision.kind !== "execute") {
    throw new SetupConflict(
      decision.kind === "conflict" ? decision.reason : undefined,
      connection.id
    );
  }

  const currentCredential = await context.store.findCredential(connection.provider_credential_id, {
    lock,
  });
  if (
    currentCredential?.status !== "failed_validation" ||
    currentCredential.credential_version !== connection.credential_version
  ) {
    throw new SetupConflict(undefined, connection.id);
  }

  return { kind: "replacement", connection, currentCredential };
}

function setupConflictResponse(error: SetupConflict): AppError {
  return conflict(error.message, error.reason ? { reason: error.reason } : undefined);
}

function assertSameSetupPlan(preflight: SetupPlan, locked: SetupPlan): void {
  if (preflight.kind !== locked.kind) {
    throw new SetupConflict(
      undefined,
      locked.kind === "replacement" ? locked.connection.id : undefined
    );
  }
  if (
    preflight.kind === "replacement" &&
    locked.kind === "replacement" &&
    (preflight.connection.id !== locked.connection.id ||
      preflight.currentCredential.id !== locked.currentCredential.id ||
      preflight.currentCredential.credential_version !==
        locked.currentCredential.credential_version)
  ) {
    throw new SetupConflict(undefined, locked.connection.id);
  }
}

function mapSubmissionResult(
  providerCredential: ProviderCredentialRow,
  connectionId: string
): ProviderCredentialSubmissionResult {
  return {
    providerCredential: mapProviderCredential(providerCredential),
    connectionId,
  };
}

export function mapProviderCredential(row: ProviderCredentialRow): SafeProviderCredential {
  const storedMetadata = parsePostgresJsonOr<Record<string, unknown>>(row.display_metadata, {});
  const appIdSuffix =
    typeof storedMetadata.appIdSuffix === "string" ? storedMetadata.appIdSuffix : undefined;

  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    scope: row.scope,
    projectId: row.project_id,
    status: row.status,
    createdAt: row.created_at,
    displayMetadata: {
      appIdSuffix,
      apiKeySuffix:
        typeof storedMetadata.apiKeySuffix === "string" ? storedMetadata.apiKeySuffix : undefined,
      primaryVaultId:
        typeof storedMetadata.primaryVaultId === "string"
          ? storedMetadata.primaryVaultId
          : undefined,
    },
  };
}

function logOrphanRisk(params: {
  provider: ByokCustodyProvider;
  providerCredentialId: string;
  storageBackend: "gcp_secret_manager";
  providerResourceVersion?: number;
  requestId: string;
  reason: "secret_write_outcome_unknown" | "secret_write_failed" | "secret_cleanup_failed";
  cause?: unknown;
}): void {
  getLogger().error(
    {
      providerCredentialId: params.providerCredentialId,
      provider: params.provider,
      storageBackend: params.storageBackend,
      ...(params.providerResourceVersion !== undefined && {
        providerResourceVersion: params.providerResourceVersion,
      }),
      requestId: params.requestId,
      reason: params.reason,
      ...(params.cause !== undefined && describeError(params.cause)),
    },
    "provider_credential_orphan_risk"
  );
}

async function auditFailure(
  c: Context<{ Bindings: Env }>,
  audit: AuditService,
  base: {
    organizationId: string;
    userId: string;
    provider: ByokCustodyProvider;
    scope: "organization" | "project";
  },
  failure: {
    reason: string;
    resourceId?: string;
    connectionId?: string;
    storageBackend?: string;
    compensationOutcome?: CompensationOutcome;
  }
): Promise<void> {
  await audit.log(c, {
    organizationId: base.organizationId,
    userId: base.userId,
    action: "submit_failed",
    resourceType: "provider_credential",
    resourceId: failure.resourceId,
    status: "failure",
    metadata: {
      provider: base.provider,
      scope: base.scope,
      reason: failure.reason,
      ...(failure.connectionId && { connectionId: failure.connectionId }),
      ...(failure.storageBackend && {
        storageBackend: failure.storageBackend,
      }),
      ...(failure.compensationOutcome && {
        compensationOutcome: failure.compensationOutcome,
      }),
    },
  });
}
