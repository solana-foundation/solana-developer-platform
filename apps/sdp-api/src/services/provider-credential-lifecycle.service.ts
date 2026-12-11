import { denormalizeFireblocksWalletId } from "@sdp/custody/provider-wallet-ids";
import { hashString } from "@sdp/payments/hash";
import { isProviderCredentialCreationInProgress } from "@sdp/types/custody";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import { getAuth, requireProjectId } from "@/lib/auth";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  internalError,
  notFound,
  providerUnavailable,
} from "@/lib/errors";
import { normalizeForFingerprint, resolveIdempotencyReplay } from "@/lib/idempotency";
import { getLogger } from "@/runtime/logger";
import { describeError, logEvent } from "@/runtime/money-path-events";
import { type AuditIntent, AuditService } from "@/services/audit.service";
import {
  CredentialSecretStoreError,
  prepareGcpCredentialSecret,
  type StoredCredentialSecret,
} from "@/services/credential-secret-store";
import {
  type ByokAccountFields,
  type ByokCredentialFields,
  type ByokRegistration,
  byokCredentialRef,
  checkByokCredential,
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
import { destroyCredentialVersion } from "@/services/custody/safe-proxy-credentials";
import type { CustodyCredential } from "@/services/custody/signing/safe-proxy-sender";
import { assertCustodyProviderAvailable } from "@/services/provider-availability.service";
import {
  abandonRefusedCredential,
  assertCredentialCreationSettled,
  recoverCredentialCreation,
} from "@/services/provider-credential-creation";
import {
  mapProviderCredential,
  type SafeProviderCredential,
} from "@/services/provider-credential-submission.service";
import {
  type CredentialReferenceRow,
  type CredentialWalletReferenceRow,
  type LifecycleCredentialRow,
  type LifecycleCredentialWithSecretRow,
  type ProviderCredentialRow,
  ProviderCredentialStore,
} from "@/services/stores/provider-credential.store";
import type { Env } from "@/types/env";

const ROTATION_UNAVAILABLE = "Credential rotation is not available";
const ROLLBACK_UNAVAILABLE = "Credential rollback is not available";
const CREDENTIAL_DEACTIVATION_UNAVAILABLE =
  "Credential cannot be deactivated from its current state";
const CREDENTIAL_IN_USE = "Credential cannot be deactivated while it is in use";

type RotationFailureCode = "invalid_credentials" | "provider_account_mismatch";
const ROTATION_VAULT_MISMATCH =
  "These credentials name a different Fireblocks vault than the Connections they replace.";

export interface ProviderCredentialLifecycle {
  providerCredential: LifecycleProviderCredential;
  rotationCandidate: LifecycleProviderCredential | null;
  impact: {
    projects: Array<{ id: string; name: string }>;
    connections: Array<{ id: string; projectId: string; status: string }>;
  };
  rollback: {
    providerCredential: LifecycleProviderCredential;
    expiresAt: string;
  } | null;
}

interface LifecycleProviderCredential extends SafeProviderCredential {
  source: LifecycleCredentialRow["source"];
}

export interface ProviderCredentialRotationResult {
  providerCredential: SafeProviderCredential;
  rotation:
    | { status: "success" }
    | { status: "failed"; code: RotationFailureCode }
    | { status: "retry_unknown"; code: "provider_response_unknown" };
}

interface LifecycleContext {
  c: Context<{ Bindings: Env }>;
  organizationId: string;
  projectId: string;
  userId: string;
  store: ProviderCredentialStore;
  audit: AuditService;
}

interface AuthorizedCredential {
  credential: LifecycleCredentialRow;
  references: CredentialReferenceRow[];
}

interface AuthorizedCandidate {
  candidate: LifecycleCredentialRow;
  predecessor: LifecycleCredentialRow;
  references: CredentialReferenceRow[];
  candidateReferences: CredentialReferenceRow[];
}

interface DeactivationTarget extends AuthorizedCredential {
  authorizationReferences: CredentialReferenceRow[];
  predecessor: LifecycleCredentialRow | null;
}

export async function getProviderCredentialLifecycle(
  c: Context<{ Bindings: Env }>,
  connectionId: string
): Promise<ProviderCredentialLifecycle> {
  const context = createContext(c);
  const credentialId = await context.store.findLifecycleConnectionCredentialId(
    context.organizationId,
    context.projectId,
    connectionId
  );
  if (!credentialId) throw notFound("Custody Connection");

  const authorized = await loadAuthorizedCredential(context, credentialId);
  const candidate =
    authorized.credential.status === "active" || authorized.credential.status === "deactivated"
      ? await context.store.findUnfinishedDirectChild(
          context.organizationId,
          authorized.credential.id
        )
      : null;
  const rollback = await loadRollbackTarget(context, authorized.credential);

  return {
    providerCredential: mapLifecycleCredential(authorized.credential),
    rotationCandidate: candidate ? mapLifecycleCredential(candidate) : null,
    impact: projectImpact(authorized.references),
    rollback: rollback
      ? {
          providerCredential: mapLifecycleCredential(rollback),
          expiresAt: rollback.secret_retention_expires_at,
        }
      : null,
  };
}

export async function rotateProviderCredential(
  c: Context<{ Bindings: Env }>,
  currentCredentialId: string,
  registration: ByokRegistration,
  idempotencyKey: string
): Promise<ProviderCredentialRotationResult> {
  const context = createContext(c);
  const target = await authorizeCredential(
    context,
    await requireChannelScopedCredential(context, currentCredentialId)
  );
  if (registration.provider !== target.credential.provider) {
    throw badRequest("Rotation provider does not match the credential");
  }
  const { fields } = registration;
  const fingerprint = await rotationFingerprint(context, currentCredentialId, fields);
  const existing = await context.store.findReplayByKey(context.organizationId, idempotencyKey);
  if (existing) {
    if (existing.rotated_from_provider_credential_id !== target.credential.id) {
      throw conflict(ROTATION_UNAVAILABLE);
    }
    const authorizedReplay = await loadAuthorizedCandidate(context, existing.id, true);
    const replay = await resolveIdempotencyReplay(() => Promise.resolve(existing), fingerprint);
    if (replay) {
      const result = await replayRotationCandidate(c, authorizedReplay);
      await retireFireblocksCsr(c, fields, result.providerCredential);
      return result;
    }
  }
  const current = await loadAuthorizedCurrent(context, currentCredentialId, ROTATION_UNAVAILABLE);
  if (
    await context.store.findUnfinishedDirectChild(context.organizationId, current.credential.id)
  ) {
    throw conflict(ROTATION_UNAVAILABLE);
  }

  assertRotationKeepsAccount(registration, current.references);
  const secret = await resolveRegistrationSecret(
    c,
    target.credential.provider,
    fields,
    idempotencyKey
  );
  const result = await submitRotationCandidate(
    context,
    current,
    registration,
    secret,
    idempotencyKey,
    fingerprint
  );
  await retireFireblocksCsr(c, fields, result.providerCredential);
  return result;
}

async function submitRotationCandidate(
  context: LifecycleContext,
  current: AuthorizedCredential,
  registration: ByokRegistration,
  secret: RegistrationSecret,
  idempotencyKey: string,
  fingerprint: string
): Promise<ProviderCredentialRotationResult> {
  const c = context.c;
  const container = await registrationContainer(secret, () =>
    context.store.findGcpContainerRef(context.organizationId, current.credential.id)
  );
  const candidateId = container.credentialId;
  const auditIntent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "submit",
    resourceType: "provider_credential",
    resourceId: candidateId,
    metadata: {
      event: "provider_credential_rotation_submission_started",
      provider: current.credential.provider,
      scope: current.credential.scope,
      predecessorCredentialId: current.credential.id,
    },
  });
  let stored: StoredCredentialSecret;
  try {
    stored =
      container.existingSecretRef === null
        ? prepareRotationSecret(c, candidateId)
        : { storageBackend: "gcp_secret_manager", secretRef: container.existingSecretRef };
  } catch (error) {
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_rotation_submission_failed"
    );
    throw error;
  }

  let candidate: LifecycleCredentialRow;
  let replay = false;
  try {
    const transaction = await getDb(c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      await lockRotationTarget(context, store, current);

      const concurrentReplay = await resolveIdempotencyReplay(async () => {
        const row = await store.findReplayByKey(context.organizationId, idempotencyKey);
        if (row && row.rotated_from_provider_credential_id !== current.credential.id) {
          throw conflict(ROTATION_UNAVAILABLE);
        }
        return row;
      }, fingerprint);
      if (concurrentReplay) return { kind: "replay" as const, id: concurrentReplay.id };
      if (
        await store.findUnfinishedDirectChild(context.organizationId, current.credential.id, {
          lock: true,
        })
      ) {
        throw conflict(ROTATION_UNAVAILABLE);
      }

      const inserted = await store.insertCredential({
        id: candidateId,
        organizationId: context.organizationId,
        projectId: current.credential.project_id,
        provider: current.credential.provider,
        label: current.credential.label,
        scope: current.credential.scope,
        source: "stored",
        stored,
        displayMetadata: credentialDisplayMetadata(registration),
        credentialFingerprint: await credentialFingerprint(registration),
        version: await store.nextCredentialVersion(context.organizationId, current.credential.id),
        rotatedFromId: current.credential.id,
        idempotencyKey,
        idempotencyFingerprint: fingerprint,
        createdBy: context.userId,
        status: "creating",
        ownsGcpContainer: container.existingSecretRef === null,
      });
      return { kind: "committed" as const, id: inserted.id };
    });
    const loaded = await context.store.findLifecycleCredential(
      context.organizationId,
      transaction.id
    );
    if (!loaded) throw internalError();
    candidate = loaded;
    // A replay never owns the external write, even if the winning row is still creating.
    replay = transaction.kind === "replay";
  } catch (error) {
    let recovered: ProviderCredentialRow | null;
    try {
      recovered = await context.store.findReplayByKey(context.organizationId, idempotencyKey);
    } catch (reconciliationError) {
      logLifecycleFailure(c, "candidate_insert_reconcile", candidateId, reconciliationError);
      logUnresolvedAuditIntent(context, auditIntent, candidateId);
      throw error;
    }
    if (recovered?.idempotency_fingerprint === fingerprint) {
      if (recovered.id !== candidateId) {
        await closeRejectedIntent(
          context,
          auditIntent,
          "provider_credential_rotation_submission_replayed"
        );
      } else if (isProviderCredentialCreationInProgress(recovered.status)) {
        logUnresolvedAuditIntent(context, auditIntent, candidateId);
      } else if (recovered.last_failure_code === "secret_creation_abandoned") {
        await closeRejectedIntent(
          context,
          auditIntent,
          "provider_credential_rotation_submission_failed"
        );
      } else {
        await completeRotationSubmissionAudit(context, auditIntent, recovered);
      }
      return completeRotationCandidate(c, recovered.id);
    }
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_rotation_submission_failed"
    );
    if (isPostgresUniqueViolation(error)) throw conflict(ROTATION_UNAVAILABLE);
    throw error;
  }

  if (replay) {
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_rotation_submission_replayed"
    );
    return replayRotationCandidate(c, await loadAuthorizedCandidate(context, candidate.id, true));
  }
  if (!stored.secretRef) throw internalError();
  return finishGcpRotationCreation(context, current, candidate, secret, auditIntent, {
    secretRef: stored.secretRef,
    container,
  });
}

async function completeRotationSubmissionAudit(
  context: LifecycleContext,
  intent: AuditIntent,
  credential: ProviderCredentialRow
): Promise<void> {
  await context.audit.completeCritical(context.c, intent, {
    metadata: {
      event: "provider_credential_rotation_submitted",
      credentialStatus: credential.status,
    },
  });
}

async function finishGcpRotationCreation(
  context: LifecycleContext,
  current: AuthorizedCredential,
  candidate: LifecycleCredentialRow,
  secret: RegistrationSecret,
  auditIntent: AuditIntent,
  target: { secretRef: string; container: RegistrationContainer }
): Promise<ProviderCredentialRotationResult> {
  const c = context.c;
  const candidateId = candidate.id;
  if (!isProviderCredentialCreationInProgress(candidate.status)) {
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_rotation_submission_failed"
    );
    throw conflict(ROTATION_UNAVAILABLE);
  }
  let written: StoredCredentialSecret | undefined;
  let refusal: AppError | null;
  try {
    written = await writeRotationSecret(context, candidateId, secret, target);
    const { secretRef, secretVersionRef } = written;
    if (!secretRef || !secretVersionRef) throw internalError();
    refusal = await rotationRefusal(context, secret, secretVersionRef);
    if (refusal === null) {
      await getDb(c.env).transaction(async (tx) => {
        const store = new ProviderCredentialStore(tx);
        await lockRotationTarget(context, store, current);
        const finalized = await store.finalizeCredentialCreation({
          organizationId: context.organizationId,
          credentialId: candidateId,
          secretRef,
          secretVersionRef,
        });
        if (!finalized) throw conflict(ROTATION_UNAVAILABLE);
      });
    }
  } catch (error) {
    const recovered = await recoverCredentialCreation(
      c,
      context.organizationId,
      candidateId,
      written
    );
    if (recovered.kind === "adopted") {
      await completeRotationSubmissionAudit(context, auditIntent, recovered.credential);
      return completeRotationCandidate(c, candidateId);
    }
    if (recovered.kind === "unknown") {
      logUnresolvedAuditIntent(context, auditIntent, candidateId);
      throw providerUnavailable("Credential creation outcome is temporarily unknown");
    }
    if (error instanceof PrivyCheckError) {
      logLifecycleFailure(c, "provider_check", candidateId, error);
      await closeRejectedIntent(
        context,
        auditIntent,
        "provider_credential_rotation_provider_check_failed"
      );
      throw internalError();
    }
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_rotation_submission_failed"
    );
    throw error;
  }
  if (refusal !== null) {
    return refuseRotationCandidate(context, candidate, written, refusal, auditIntent);
  }
  await completeRotationSubmissionAudit(context, auditIntent, { ...candidate, status: "pending" });
  return completeRotationCandidate(c, candidate.id);
}

async function rotationRefusal(
  context: LifecycleContext,
  secret: RegistrationSecret,
  secretVersionRef: string
): Promise<AppError | null> {
  switch (secret.provider) {
    case "privy":
      return privyCredentialRefusal(context.c.env, secretVersionRef);
    case "fireblocks":
      return null;
    default: {
      const unhandled: never = secret;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function refuseRotationCandidate(
  context: LifecycleContext,
  candidate: LifecycleCredentialRow,
  written: StoredCredentialSecret,
  refusal: AppError,
  auditIntent: AuditIntent
): Promise<never> {
  const outcome = await abandonRefusedCredential(
    context.c,
    context.organizationId,
    candidate.id,
    candidate.provider,
    written
  );
  switch (outcome) {
    case "abandoned":
      await closeRejectedIntent(
        context,
        auditIntent,
        "provider_credential_rotation_submission_failed"
      );
      throw refusal;
    case "unknown":
      logUnresolvedAuditIntent(context, auditIntent, candidate.id);
      throw providerUnavailable("Credential creation outcome is temporarily unknown");
    default: {
      const unhandled: never = outcome;
      throw new Error(`Unhandled credential refusal outcome: ${String(unhandled)}`);
    }
  }
}

async function lockRotationTarget(
  context: LifecycleContext,
  store: ProviderCredentialStore,
  current: AuthorizedCredential
): Promise<void> {
  await assertLockedAuthorization(context, store, current.references);
  const references = await store.listCredentialReferences(
    context.organizationId,
    current.credential.id,
    { lock: true }
  );
  const credential = await store.findLifecycleCredential(
    context.organizationId,
    current.credential.id,
    { lock: true }
  );
  assertCurrentSnapshot(credential, references, current, ROTATION_UNAVAILABLE);
}

export async function completeRotationCandidate(
  c: Context<{ Bindings: Env }>,
  candidateId: string
): Promise<ProviderCredentialRotationResult> {
  const context = createContext(c);
  const candidate = await requireChannelScopedCredential(context, candidateId);
  const loaded = await authorizeCandidate(context, candidate, false, ROTATION_UNAVAILABLE);
  assertCredentialCreationSettled(loaded.candidate);
  if (loaded.candidate.status === "active") {
    return rotationResult(loaded.candidate, "success");
  }
  if (loaded.candidate.status === "failed_validation") {
    const code = safeRotationFailureCode(loaded.candidate.last_failure_code);
    if (!code) throw conflict(ROTATION_UNAVAILABLE);
    return rotationResult(loaded.candidate, "failed", code);
  }
  if (loaded.candidate.status !== "pending") throw conflict(ROTATION_UNAVAILABLE);
  if (loaded.references.length === 0 || loaded.candidateReferences.length > 0) {
    throw conflict(ROTATION_UNAVAILABLE);
  }

  const auditIntent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "rotate",
    resourceType: "provider_credential",
    resourceId: loaded.candidate.id,
    metadata: {
      event: "provider_credential_rotation_started",
      provider: loaded.candidate.provider,
      scope: loaded.candidate.scope,
      fromProviderCredentialId: loaded.predecessor.id,
      toProviderCredentialId: loaded.candidate.id,
      connectionIds: referenceIds(loaded.references),
      projectIds: [...new Set(loaded.references.map((row) => row.project_id))].sort(),
    },
  });
  let candidateSecret: LifecycleCredentialWithSecretRow;
  let authentication: ReplacementCredential;
  try {
    candidateSecret = await requireLifecycleCredentialSecret(context, loaded.candidate.id);
    authentication = replacementCredential(candidateSecret);
  } catch (error) {
    return reconcileCandidateSecretReadFailure(c, context, loaded.candidate.id, error, auditIntent);
  }
  switch (candidateSecret.status) {
    case "pending":
      break;
    case "creating":
    case "active":
    case "failed_validation":
    case "retired":
    case "deactivated": {
      // Another request settled this candidate first: answer with its outcome.
      let replay: ProviderCredentialRotationResult;
      try {
        replay = await replayRotationCandidate(
          c,
          await loadAuthorizedCandidate(context, loaded.candidate.id, true)
        );
      } catch (error) {
        await closeRejectedIntent(
          context,
          auditIntent,
          "provider_credential_rotation_not_committed"
        );
        throw error;
      }
      await closeRejectedIntent(context, auditIntent, "provider_credential_rotation_replayed");
      return replay;
    }
    default: {
      const unhandled: never = candidateSecret.status;
      throw new Error(`Unhandled provider credential status: ${String(unhandled)}`);
    }
  }
  const wallets =
    authentication.provider === "fireblocks"
      ? await context.store.listCredentialWalletReferences(
          context.organizationId,
          loaded.predecessor.id
        )
      : [];
  const checked = await checkCredentialReplacement(
    c.env,
    authentication,
    loaded.references,
    wallets
  );
  const check = checked.status;
  if (check === "retry_unknown") {
    const race = await settleCandidateOutcome(context, loaded, "retry_unknown", auditIntent);
    if (race) return race;
    return rotationResult(loaded.candidate, "retry_unknown", "provider_response_unknown");
  }

  if (checked.status === "failed") {
    const code = checked.code;
    const race = await settleCandidateOutcome(context, loaded, code, auditIntent);
    if (race?.rotation.status === "success") return race;
    await cleanupTerminalCredential(c, candidateSecret);
    if (race) return race;
    return rotationResult({ ...loaded.candidate, status: "failed_validation" }, "failed", code);
  }

  let applied = false;
  try {
    await getDb(c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      await assertLockedAuthorization(context, store, loaded.references);
      const lockedReferences = await store.listCredentialReferences(
        context.organizationId,
        loaded.predecessor.id,
        { lock: true }
      );
      const lockedCandidateReferences = await store.listCredentialReferences(
        context.organizationId,
        loaded.candidate.id,
        { lock: true }
      );
      const lockedCandidate = await store.findLifecycleCredential(
        context.organizationId,
        loaded.candidate.id,
        { lock: true }
      );
      const lockedPredecessor = await store.findLifecycleCredential(
        context.organizationId,
        loaded.predecessor.id,
        { lock: true }
      );
      assertCandidateSnapshot(lockedCandidate, lockedPredecessor, lockedReferences, loaded);
      if (lockedCandidateReferences.length > 0) throw conflict(ROTATION_UNAVAILABLE);
      await assertCredentialWalletSnapshot(
        context,
        store,
        loaded.predecessor,
        wallets,
        ROTATION_UNAVAILABLE
      );
      const changed = await store.cutOverRotation({
        organizationId: context.organizationId,
        predecessorId: loaded.predecessor.id,
        candidateId: loaded.candidate.id,
        candidateScopeKey: loaded.candidate.scope_key,
        expectedConnectionIds: referenceIds(loaded.references),
      });
      if (!changed) {
        throw conflict(ROTATION_UNAVAILABLE);
      }
      applied = true;
    });
  } catch (error) {
    logLifecycleFailure(c, "rotation_commit", loaded.candidate.id, error);
    const visible = await rotationCommitIsVisible(context, loaded);
    if (visible === true) {
      if (applied) {
        logUnresolvedAuditIntent(context, auditIntent, loaded.candidate.id);
      } else {
        await closeRejectedIntent(context, auditIntent, "provider_credential_rotation_replayed");
        await loadAuthorizedCandidate(context, loaded.candidate.id);
      }
      return rotationResult({ ...loaded.candidate, status: "active" }, "success");
    }
    if (applied || visible === null) {
      throw providerUnavailable("Credential rotation outcome is temporarily unknown");
    }
    await closeRejectedIntent(context, auditIntent, "provider_credential_rotation_not_committed");
    if (error instanceof AppError) throw error;
    throw conflict(ROTATION_UNAVAILABLE);
  }
  await context.audit.completeCritical(c, auditIntent, {
    metadata: { event: "provider_credential_rotated", provider: loaded.candidate.provider },
  });
  return rotationResult({ ...loaded.candidate, status: "active" }, "success");
}

export async function rollbackProviderCredential(
  c: Context<{ Bindings: Env }>,
  currentCredentialId: string
): Promise<{ providerCredential: SafeProviderCredential }> {
  const context = createContext(c);
  const current = assertCurrentCredential(
    await authorizeCredential(
      context,
      await requireChannelScopedCredential(context, currentCredentialId)
    ),
    ROLLBACK_UNAVAILABLE
  );
  if (
    await context.store.findUnfinishedDirectChild(context.organizationId, current.credential.id)
  ) {
    throw conflict(ROLLBACK_UNAVAILABLE);
  }
  const predecessor = await loadRollbackTarget(context, current.credential);
  if (!predecessor) throw conflict(ROLLBACK_UNAVAILABLE);

  const auditIntent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "rollback",
    resourceType: "provider_credential",
    resourceId: predecessor.id,
    metadata: {
      event: "provider_credential_rollback_started",
      provider: current.credential.provider,
      scope: current.credential.scope,
      fromProviderCredentialId: current.credential.id,
      toProviderCredentialId: predecessor.id,
      connectionIds: referenceIds(current.references),
      projectIds: [...new Set(current.references.map((row) => row.project_id))].sort(),
    },
  });
  let failureCode = "credential_storage_unavailable";
  let wallets: CredentialWalletReferenceRow[] = [];
  try {
    let predecessorSecret: LifecycleCredentialWithSecretRow;
    let authentication: ReplacementCredential;
    try {
      predecessorSecret = await requireLifecycleCredentialSecret(context, predecessor.id);
      authentication = replacementCredential(predecessorSecret);
    } catch (error) {
      const refreshedCurrent = await loadAuthorizedCurrent(
        context,
        currentCredentialId,
        ROLLBACK_UNAVAILABLE
      );
      const refreshedPredecessor = await loadRollbackTarget(context, refreshedCurrent.credential);
      if (
        refreshedPredecessor?.id !== predecessor.id ||
        !sameReferences(refreshedCurrent.references, current.references)
      ) {
        throw conflict(ROLLBACK_UNAVAILABLE);
      }
      throw error;
    }
    switch (predecessorSecret.status) {
      case "retired":
        break;
      case "active":
        // Another request may have committed this same rollback first: answer with its outcome.
        if ((await rollbackCommitIsVisible(context, current, predecessor)) === true) {
          await loadAuthorizedCurrent(context, predecessor.id, ROLLBACK_UNAVAILABLE);
          await closeRejectedIntent(context, auditIntent, "provider_credential_rollback_replayed");
          return {
            providerCredential: mapProviderCredential({ ...predecessor, status: "active" }),
          };
        }
        failureCode = "rollback_target_changed";
        throw conflict(ROLLBACK_UNAVAILABLE);
      case "creating":
      case "pending":
      case "failed_validation":
      case "deactivated":
        failureCode = "rollback_target_changed";
        throw conflict(ROLLBACK_UNAVAILABLE);
      default: {
        const unhandled: never = predecessorSecret.status;
        throw new Error(`Unhandled provider credential status: ${String(unhandled)}`);
      }
    }
    failureCode = "provider_response_unknown";
    if (authentication.provider === "fireblocks") {
      wallets = await context.store.listCredentialWalletReferences(
        context.organizationId,
        current.credential.id
      );
    }
    const checked = await checkCredentialReplacement(
      c.env,
      authentication,
      current.references,
      wallets
    );
    const check = checked.status;
    if (check === "retry_unknown") {
      throw providerUnavailable("Credential provider is temporarily unavailable");
    }
    if (checked.status === "failed") {
      failureCode = checked.code;
      throw conflict(ROLLBACK_UNAVAILABLE);
    }
  } catch (error) {
    await context.audit.completeCritical(c, auditIntent, {
      status: "failure",
      metadata: { event: "provider_credential_rollback_failed", failureCode },
    });
    throw error;
  }
  let applied = false;
  try {
    await getDb(c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      await assertLockedAuthorization(context, store, current.references);
      const lockedReferences = await store.listCredentialReferences(
        context.organizationId,
        current.credential.id,
        { lock: true }
      );
      const lockedCurrent = await store.findLifecycleCredential(
        context.organizationId,
        current.credential.id,
        { lock: true }
      );
      const lockedPredecessor = await store.findLifecycleCredential(
        context.organizationId,
        predecessor.id,
        { lock: true }
      );
      assertRollbackSnapshot(lockedCurrent, lockedPredecessor, lockedReferences, current);
      await assertCredentialWalletSnapshot(
        context,
        store,
        current.credential,
        wallets,
        ROLLBACK_UNAVAILABLE
      );
      if (
        await store.findUnfinishedDirectChild(context.organizationId, current.credential.id, {
          lock: true,
        })
      ) {
        throw conflict(ROLLBACK_UNAVAILABLE);
      }
      const changed = await store.rollBackCredential({
        organizationId: context.organizationId,
        currentId: current.credential.id,
        predecessorId: predecessor.id,
        predecessorScopeKey: predecessor.scope_key,
        expectedConnectionIds: referenceIds(current.references),
      });
      if (!changed) {
        throw conflict(ROLLBACK_UNAVAILABLE);
      }
      applied = true;
    });
  } catch (error) {
    logLifecycleFailure(c, "rollback_commit", currentCredentialId, error);
    const visible = await rollbackCommitIsVisible(context, current, predecessor);
    if (visible === true) {
      if (applied) {
        logUnresolvedAuditIntent(context, auditIntent, predecessor.id);
      } else {
        await closeRejectedIntent(context, auditIntent, "provider_credential_rollback_replayed");
        await loadAuthorizedCurrent(context, predecessor.id, ROLLBACK_UNAVAILABLE);
      }
      return {
        providerCredential: mapProviderCredential({ ...predecessor, status: "active" }),
      };
    }
    if (applied || visible === null) {
      throw providerUnavailable("Credential rollback outcome is temporarily unknown");
    }
    await closeRejectedIntent(context, auditIntent, "provider_credential_rollback_not_committed");
    if (error instanceof AppError) throw error;
    throw conflict(ROLLBACK_UNAVAILABLE);
  }
  await context.audit.completeCritical(c, auditIntent, {
    metadata: { event: "provider_credential_rolled_back", provider: current.credential.provider },
  });
  return {
    providerCredential: mapProviderCredential({ ...predecessor, status: "active" }),
  };
}

export async function deactivateProviderCredential(
  c: Context<{ Bindings: Env }>,
  credentialId: string
): Promise<{ providerCredential: SafeProviderCredential }> {
  const context = createContext(c);
  const loaded = await loadDeactivationTarget(context, credentialId);
  if (loaded.credential.status === "deactivated") {
    const secret = await requireLifecycleCredentialSecret(context, credentialId);
    await cleanupTerminalCredential(c, secret);
    return { providerCredential: mapProviderCredential(loaded.credential) };
  }
  const expectedStatus = loaded.credential.status;
  if (
    expectedStatus !== "pending" &&
    expectedStatus !== "active" &&
    expectedStatus !== "creating"
  ) {
    await auditCredentialDeactivationRefusal(context, loaded, "invalid_state");
    throw conflict(CREDENTIAL_DEACTIVATION_UNAVAILABLE);
  }
  // Keep A's cancellation path for an in-flight rotation, not unfinished initial setup.
  if (
    expectedStatus === "creating" &&
    (loaded.predecessor?.status !== "active" || loaded.authorizationReferences.length === 0)
  ) {
    await auditCredentialDeactivationRefusal(context, loaded, "invalid_state");
    throw conflict(CREDENTIAL_DEACTIVATION_UNAVAILABLE);
  }
  if (loaded.references.length > 0) {
    await auditCredentialDeactivationRefusal(context, loaded, "credential_in_use");
    throw conflict(CREDENTIAL_IN_USE);
  }
  if (await context.store.hasActiveCredentialWallet(context.organizationId, credentialId)) {
    await auditCredentialDeactivationRefusal(context, loaded, "active_wallets");
    throw conflict(CREDENTIAL_IN_USE);
  }
  const secret = await requireLifecycleCredentialSecret(context, credentialId);
  const rotationCancellation =
    expectedStatus !== "active" &&
    loaded.predecessor !== null &&
    loaded.predecessor.status !== "failed_validation";
  const completedEvent = rotationCancellation
    ? "provider_credential_rotation_canceled"
    : "provider_credential_deactivated";

  const auditIntent = await context.audit.beginCritical(c, {
    organizationId: context.organizationId,
    userId: context.userId,
    action: "deactivate",
    resourceType: "provider_credential",
    resourceId: credentialId,
    metadata: {
      event: rotationCancellation
        ? "provider_credential_rotation_cancellation_started"
        : "provider_credential_deactivation_started",
      provider: loaded.credential.provider,
    },
  });
  let applied = false;
  let refusalReason: "concurrent_change" | "credential_in_use" | null = null;
  let refusalTarget = loaded;
  try {
    await getDb(c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      if (
        !(await store.lockAuthorizedProjects(context.organizationId, context.userId, [
          context.projectId,
          ...loaded.authorizationReferences.map((reference) => reference.project_id),
        ]))
      ) {
        throw forbidden("Requested project is not accessible");
      }
      await store.lockCredentialReferenceRows(
        context.organizationId,
        loaded.authorizationReferences.map((reference) => reference.id)
      );
      const lockedCredential = await store.findLifecycleCredential(
        context.organizationId,
        credentialId,
        { lock: true }
      );
      if (
        !lockedCredential ||
        lockedCredential.status !== expectedStatus ||
        lockedCredential.rotated_from_provider_credential_id !==
          loaded.credential.rotated_from_provider_credential_id
      ) {
        refusalReason = "concurrent_change";
        if (lockedCredential) refusalTarget = { ...loaded, credential: lockedCredential };
        throw conflict(CREDENTIAL_DEACTIVATION_UNAVAILABLE);
      }
      const lockedPredecessor = loaded.predecessor
        ? await store.findLifecycleCredential(context.organizationId, loaded.predecessor.id, {
            lock: true,
          })
        : null;
      const references = await store.listCredentialReferences(context.organizationId, credentialId);
      const authorizationReferences = loaded.predecessor
        ? [
            ...(lockedPredecessor?.status === "active"
              ? await store.listCredentialReferences(context.organizationId, loaded.predecessor.id)
              : await store.listCredentialLineageReferences(context.organizationId, credentialId)),
            ...references,
          ]
        : references;
      if (
        !sameReferences(authorizationReferences, loaded.authorizationReferences) ||
        !sameReferences(references, loaded.references) ||
        (expectedStatus === "creating" &&
          (lockedPredecessor?.status !== "active" || authorizationReferences.length === 0))
      ) {
        refusalReason = "concurrent_change";
        throw conflict(CREDENTIAL_DEACTIVATION_UNAVAILABLE);
      }
      const changed =
        expectedStatus === "creating"
          ? await store.abandonCredentialCreation({
              organizationId: context.organizationId,
              credentialId,
            })
          : await store.deactivateCredential({
              organizationId: context.organizationId,
              credentialId,
              expectedStatus,
              predecessorId: loaded.credential.rotated_from_provider_credential_id,
            });
      if (!changed) {
        refusalReason = "credential_in_use";
        throw conflict(CREDENTIAL_IN_USE);
      }
      applied = true;
    });
  } catch (error) {
    logLifecycleFailure(c, "deactivation_commit", credentialId, error);
    // Another request's completed transition cannot override this request's access denial.
    if (error instanceof AppError && error.code === "FORBIDDEN") {
      await closeRejectedIntent(
        context,
        auditIntent,
        "provider_credential_deactivation_not_committed"
      );
      throw error;
    }
    const visible = await deactivationCommitIsVisible(context, loaded);
    if (visible === true) {
      await loadDeactivationTarget(context, credentialId);
      // A lost COMMIT reply does not prove which concurrent request won. Keep
      // an applied-but-uncertain intent open instead of duplicating its outcome.
      if (applied) {
        logUnresolvedAuditIntent(context, auditIntent, credentialId);
      } else {
        await closeRejectedIntent(
          context,
          auditIntent,
          "provider_credential_deactivation_replayed"
        );
      }
      await cleanupTerminalCredential(c, secret);
      return {
        providerCredential: mapProviderCredential({ ...loaded.credential, status: "deactivated" }),
      };
    }
    if (applied || visible === null) {
      throw providerUnavailable("Credential deactivation outcome is temporarily unknown");
    }
    await closeRejectedIntent(
      context,
      auditIntent,
      "provider_credential_deactivation_not_committed"
    );
    if (refusalReason) {
      await auditCredentialDeactivationRefusal(context, refusalTarget, refusalReason);
    }
    if (error instanceof AppError) throw error;
    throw providerUnavailable("Credential deactivation is temporarily unavailable");
  }
  await cleanupTerminalCredential(c, secret);
  await context.audit.completeCritical(c, auditIntent, {
    metadata: { event: completedEvent, provider: loaded.credential.provider },
  });
  return {
    providerCredential: mapProviderCredential({ ...loaded.credential, status: "deactivated" }),
  };
}

async function auditCredentialDeactivationRefusal(
  context: LifecycleContext,
  target: DeactivationTarget,
  reasonCode: "invalid_state" | "credential_in_use" | "active_wallets" | "concurrent_change"
): Promise<void> {
  try {
    await context.audit.log(context.c, {
      organizationId: context.organizationId,
      userId: context.userId,
      action: "blocked_deactivation",
      resourceType: "provider_credential",
      resourceId: target.credential.id,
      status: "failure",
      metadata: {
        event: "provider_credential_deactivation_blocked",
        provider: target.credential.provider,
        scope: target.credential.scope,
        projectId: context.projectId,
        credentialStatus: target.credential.status,
        reasonCode,
      },
    });
  } catch {
    getLogger().error(
      {
        event: "audit_deactivation_refusal_persistence_failed",
        organizationId: context.organizationId,
        projectId: context.projectId,
        resourceType: "provider_credential",
        resourceId: target.credential.id,
        requestId: context.c.get("requestId"),
        reasonCode,
      },
      "Deactivation refusal was not persisted"
    );
  }
}

async function loadDeactivationTarget(
  context: LifecycleContext,
  credentialId: string
): Promise<DeactivationTarget> {
  const authorized = await loadAuthorizedCredential(context, credentialId);
  if (
    authorized.credential.source === "stored" &&
    authorized.credential.rotated_from_provider_credential_id &&
    authorized.credential.status !== "active"
  ) {
    const candidate = await loadAuthorizedCandidate(
      context,
      credentialId,
      true,
      CREDENTIAL_DEACTIVATION_UNAVAILABLE
    );
    return {
      credential: candidate.candidate,
      references: candidate.candidateReferences,
      authorizationReferences: [...candidate.references, ...candidate.candidateReferences],
      predecessor: candidate.predecessor,
    };
  }
  return { ...authorized, authorizationReferences: authorized.references, predecessor: null };
}

function createContext(c: Context<{ Bindings: Env }>): LifecycleContext {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  if (!auth.userId) throw internalError();
  const db = getDb(c.env);
  return {
    c,
    organizationId: auth.organizationId,
    projectId,
    userId: auth.userId,
    store: new ProviderCredentialStore(db),
    audit: new AuditService(db),
  };
}

/**
 * Loads a lifecycle credential visible from the request's project: an organization-scoped
 * credential, or one scoped to this project.
 *
 * @param context - The lifecycle request context.
 * @param credentialId - The Provider Credential to load.
 * @returns The credential row.
 * @throws 404 when the credential is missing or scoped to another project.
 */
async function requireScopedLifecycleCredential(
  context: LifecycleContext,
  credentialId: string
): Promise<LifecycleCredentialRow> {
  const credential = await requireLifecycleCredential(context, credentialId);
  if (credential.scope === "project" && credential.project_id !== context.projectId) {
    throw notFound("Provider Credential");
  }
  return credential;
}

/**
 * The one release-channel gate for lifecycle operations that can reach the Provider
 * (rotate, complete-rotation, rollback). It loads the project-scoped row and refuses an
 * out-of-channel (provider, byok) pair before authorization, any state check (409) and
 * any Provider call. Teardown (deactivate, which also cancels a rotation) and the
 * lifecycle read stay ungated, matching Connection deactivation and listing.
 *
 * @param context - The lifecycle request context.
 * @param credentialId - The Provider Credential the operation acts on.
 * @returns The credential row.
 * @throws 404 when the credential is missing or scoped to another project.
 * @throws 403 when the credential's (provider, byok) pair is outside the release channel.
 */
async function requireChannelScopedCredential(
  context: LifecycleContext,
  credentialId: string
): Promise<LifecycleCredentialRow> {
  const credential = await requireScopedLifecycleCredential(context, credentialId);
  assertCustodyProviderAvailable(context.c.env, credential.provider, "byok");
  return credential;
}

/**
 * Loads the references that bind a scoped credential and checks the actor may act on them.
 *
 * @param context - The lifecycle request context.
 * @param credential - The credential row, already loaded through the project-scope check.
 * @returns The credential with its references.
 */
async function authorizeCredential(
  context: LifecycleContext,
  credential: LifecycleCredentialRow
): Promise<AuthorizedCredential> {
  const references = await context.store.listCredentialReferences(
    context.organizationId,
    credential.id
  );
  await assertAuthorization(context, references);
  return { credential, references };
}

async function loadAuthorizedCredential(
  context: LifecycleContext,
  credentialId: string
): Promise<AuthorizedCredential> {
  return authorizeCredential(
    context,
    await requireScopedLifecycleCredential(context, credentialId)
  );
}

async function loadAuthorizedCurrent(
  context: LifecycleContext,
  credentialId: string,
  unavailableMessage: string
): Promise<AuthorizedCredential> {
  return assertCurrentCredential(
    await loadAuthorizedCredential(context, credentialId),
    unavailableMessage
  );
}

/**
 * Checks that an authorized credential is the active, stored credential behind at
 * least one reference, the only state a rotation or rollback starts from.
 *
 * @param authorized - The credential with its references.
 * @param unavailableMessage - The 409 message when the credential is not current.
 * @returns The same authorized credential.
 * @throws 409 when the credential is not current.
 */
function assertCurrentCredential(
  authorized: AuthorizedCredential,
  unavailableMessage: string
): AuthorizedCredential {
  if (
    authorized.credential.status !== "active" ||
    authorized.credential.source !== "stored" ||
    authorized.references.length === 0
  ) {
    throw conflict(unavailableMessage);
  }
  return authorized;
}

async function loadAuthorizedCandidate(
  context: LifecycleContext,
  candidateId: string,
  allowHistorical = false,
  unavailableMessage = ROTATION_UNAVAILABLE
): Promise<AuthorizedCandidate> {
  return authorizeCandidate(
    context,
    await requireScopedLifecycleCredential(context, candidateId),
    allowHistorical,
    unavailableMessage
  );
}

/**
 * Checks that a scoped credential is a stored rotation candidate the actor may act on,
 * and loads its predecessor and the references that authorize it.
 *
 * @param context - The lifecycle request context.
 * @param candidate - The candidate row, already loaded through the project-scope check.
 * @param allowHistorical - Whether a candidate whose lineage has no active credential is accepted.
 * @param unavailableMessage - The 409 message when the credential is not an eligible candidate.
 * @returns The candidate, its predecessor, the authorizing references and the candidate's own references.
 * @throws 409 when the credential is not an eligible rotation candidate.
 */
async function authorizeCandidate(
  context: LifecycleContext,
  candidate: LifecycleCredentialRow,
  allowHistorical: boolean,
  unavailableMessage: string
): Promise<AuthorizedCandidate> {
  if (!candidate.rotated_from_provider_credential_id || candidate.source !== "stored") {
    throw conflict(unavailableMessage);
  }
  const predecessor = await requireLifecycleCredential(
    context,
    candidate.rotated_from_provider_credential_id
  );
  const candidateReferences = await context.store.listCredentialReferences(
    context.organizationId,
    candidate.id
  );
  const references =
    candidate.status === "active"
      ? candidateReferences
      : predecessor.status === "active"
        ? await context.store.listCredentialReferences(context.organizationId, predecessor.id)
        : await context.store.listCredentialLineageReferences(context.organizationId, candidate.id);
  await assertAuthorization(context, [...references, ...candidateReferences]);
  if (!allowHistorical && candidate.status !== "active" && predecessor.status !== "active") {
    throw conflict(unavailableMessage);
  }
  return { candidate, predecessor, references, candidateReferences };
}

async function replayRotationCandidate(
  c: Context<{ Bindings: Env }>,
  loaded: Awaited<ReturnType<typeof loadAuthorizedCandidate>>
): Promise<ProviderCredentialRotationResult> {
  const candidate = loaded.candidate;
  assertCredentialCreationSettled(candidate);
  if (candidate.status === "pending") return completeRotationCandidate(c, candidate.id);
  if (
    (candidate.status === "active" || candidate.status === "retired") &&
    candidate.last_validated_at
  ) {
    return rotationResult(candidate, "success");
  }
  if (candidate.status === "failed_validation") {
    const code = safeRotationFailureCode(candidate.last_failure_code);
    if (code) return rotationResult(candidate, "failed", code);
  }
  throw conflict(ROTATION_UNAVAILABLE);
}

async function reconcileCandidateSecretReadFailure(
  c: Context<{ Bindings: Env }>,
  context: LifecycleContext,
  candidateId: string,
  error: unknown,
  auditIntent: AuditIntent
): Promise<ProviderCredentialRotationResult> {
  try {
    const current = await loadAuthorizedCandidate(context, candidateId, true);
    if (current.candidate.status === "pending") throw error;
    const replay = await replayRotationCandidate(c, current);
    await closeRejectedIntent(context, auditIntent, "provider_credential_rotation_replayed");
    return replay;
  } catch (failure) {
    await context.audit.completeCritical(c, auditIntent, {
      status: "failure",
      metadata: {
        event: "provider_credential_rotation_failed",
        failureCode: "credential_storage_unavailable",
      },
    });
    throw failure;
  }
}

async function requireLifecycleCredential(
  context: LifecycleContext,
  credentialId: string
): Promise<LifecycleCredentialRow> {
  const row = await context.store.findLifecycleCredential(context.organizationId, credentialId);
  if (!row) throw notFound("Provider Credential");
  return row;
}

async function requireLifecycleCredentialSecret(
  context: LifecycleContext,
  credentialId: string
): Promise<LifecycleCredentialWithSecretRow> {
  const row = await context.store.findLifecycleCredentialWithSecret(
    context.organizationId,
    credentialId
  );
  if (!row) throw notFound("Provider Credential");
  return row;
}

async function assertAuthorization(
  context: LifecycleContext,
  references: readonly CredentialReferenceRow[]
): Promise<void> {
  if (
    !(await context.store.lockAuthorizedProjects(
      context.organizationId,
      context.userId,
      references.map((reference) => reference.project_id)
    ))
  ) {
    throw forbidden("Requested project is not accessible");
  }
}

async function assertLockedAuthorization(
  context: LifecycleContext,
  store: ProviderCredentialStore,
  references: readonly CredentialReferenceRow[]
): Promise<void> {
  if (
    references.length === 0 ||
    !(await store.lockAuthorizedProjects(
      context.organizationId,
      context.userId,
      references.map((reference) => reference.project_id)
    ))
  ) {
    throw forbidden("Requested project is not accessible");
  }
}

async function loadRollbackTarget(
  context: LifecycleContext,
  current: LifecycleCredentialRow
): Promise<(LifecycleCredentialRow & { secret_retention_expires_at: string }) | null> {
  if (current.status !== "active" || !current.rotated_from_provider_credential_id) return null;
  const predecessor = await context.store.findLifecycleCredential(
    context.organizationId,
    current.rotated_from_provider_credential_id
  );
  if (
    predecessor?.status !== "retired" ||
    predecessor.source !== "stored" ||
    predecessor.secret_retention_expires_at === null
  ) {
    return null;
  }
  const expiryMs = parseStoredTimestamp(predecessor.secret_retention_expires_at);
  if (!(expiryMs > (await context.store.getDatabaseNowMs()))) return null;
  return { ...predecessor, secret_retention_expires_at: new Date(expiryMs).toISOString() };
}

async function settleCandidateOutcome(
  context: LifecycleContext,
  expected: Awaited<ReturnType<typeof loadAuthorizedCandidate>>,
  outcome: "retry_unknown" | RotationFailureCode,
  auditIntent: AuditIntent
): Promise<ProviderCredentialRotationResult | null> {
  let applied = false;
  try {
    await getDb(context.c.env).transaction(async (tx) => {
      const store = new ProviderCredentialStore(tx);
      await assertLockedAuthorization(context, store, expected.references);
      const lockedReferences = await store.listCredentialReferences(
        context.organizationId,
        expected.predecessor.id,
        { lock: true }
      );
      const lockedCandidateReferences = await store.listCredentialReferences(
        context.organizationId,
        expected.candidate.id,
        { lock: true }
      );
      const lockedCandidate = await store.findLifecycleCredential(
        context.organizationId,
        expected.candidate.id,
        { lock: true }
      );
      const lockedPredecessor = await store.findLifecycleCredential(
        context.organizationId,
        expected.predecessor.id,
        { lock: true }
      );
      assertCandidateSnapshot(lockedCandidate, lockedPredecessor, lockedReferences, expected);
      if (lockedCandidateReferences.length > 0) throw conflict(ROTATION_UNAVAILABLE);
      const persisted =
        outcome === "retry_unknown"
          ? await store.recordRotationRetryUnknown(expected.candidate.id)
          : await store.recordRotationFailure(expected.candidate.id, outcome);
      if (!persisted) throw conflict(ROTATION_UNAVAILABLE);
      applied = true;
    });
  } catch (error) {
    logLifecycleFailure(context.c, "candidate_outcome_write", expected.candidate.id, error);
    let current: Awaited<ReturnType<typeof loadAuthorizedCandidate>>;
    try {
      current = await loadAuthorizedCandidate(context, expected.candidate.id);
    } catch (reconciliationError) {
      logLifecycleFailure(
        context.c,
        "candidate_outcome_read",
        expected.candidate.id,
        reconciliationError
      );
      if (reconciliationError instanceof AppError) throw reconciliationError;
      throw providerUnavailable("Credential rotation outcome is temporarily unknown");
    }
    if (!applied) {
      await closeRejectedIntent(
        context,
        auditIntent,
        "provider_credential_rotation_rejection_not_committed"
      );
    } else {
      logUnresolvedAuditIntent(context, auditIntent, expected.candidate.id);
    }
    // A failed COMMIT followed by the expected state does not prove which
    // concurrent request wrote it. Keep that intent unresolved, not a duplicate outcome.
    if (
      outcome === "retry_unknown" &&
      current.candidate.status === "pending" &&
      current.candidate.last_failure_code === "provider_response_unknown"
    ) {
      return null;
    }
    if (current.candidate.status === "active") {
      return rotationResult(current.candidate, "success");
    }
    if (current.candidate.status === "failed_validation") {
      const code = safeRotationFailureCode(current.candidate.last_failure_code);
      if (code) return rotationResult(current.candidate, "failed", code);
    }
    if (error instanceof AppError) throw error;
    throw providerUnavailable("Credential rotation outcome is temporarily unknown");
  }
  await context.audit.completeCritical(context.c, auditIntent, {
    status: "failure",
    metadata: {
      event:
        outcome === "retry_unknown"
          ? "provider_credential_rotation_retry_unknown"
          : "provider_credential_rotation_rejected",
      provider: expected.candidate.provider,
      failureCode: outcome === "retry_unknown" ? "provider_response_unknown" : outcome,
    },
  });
  return null;
}

function projectImpact(
  references: readonly CredentialReferenceRow[]
): ProviderCredentialLifecycle["impact"] {
  return {
    projects: [
      ...new Map(
        references.map((row) => [row.project_id, { id: row.project_id, name: row.project_name }])
      ).values(),
    ],
    connections: references.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      status: row.status,
    })),
  };
}

function referenceIds(references: readonly CredentialReferenceRow[]): string[] {
  return references.map((reference) => reference.id).sort();
}

function sameReferences(
  left: readonly CredentialReferenceRow[],
  right: readonly CredentialReferenceRow[]
): boolean {
  return (
    JSON.stringify(
      left.map((row) => [row.id, row.project_id, row.status, row.provider_account_fingerprint])
    ) ===
    JSON.stringify(
      right.map((row) => [row.id, row.project_id, row.status, row.provider_account_fingerprint])
    )
  );
}

function assertCurrentSnapshot(
  lockedCredential: LifecycleCredentialRow | null,
  lockedReferences: CredentialReferenceRow[],
  expected: AuthorizedCredential,
  message: string
): asserts lockedCredential is LifecycleCredentialRow {
  if (
    lockedCredential?.status !== "active" ||
    lockedCredential.id !== expected.credential.id ||
    !sameReferences(lockedReferences, expected.references)
  ) {
    throw conflict(message);
  }
}

function assertCandidateSnapshot(
  candidate: LifecycleCredentialRow | null,
  predecessor: LifecycleCredentialRow | null,
  references: CredentialReferenceRow[],
  expected: {
    candidate: LifecycleCredentialRow;
    predecessor: LifecycleCredentialRow;
    references: CredentialReferenceRow[];
  },
  unavailableMessage = ROTATION_UNAVAILABLE,
  expectedStatus: "pending" | "creating" = "pending"
): void {
  if (
    !candidate ||
    !predecessor ||
    candidate.status !== expectedStatus ||
    predecessor.status !== "active" ||
    candidate.rotated_from_provider_credential_id !== predecessor.id ||
    !sameReferences(references, expected.references)
  ) {
    throw conflict(unavailableMessage);
  }
}

function assertRollbackSnapshot(
  current: LifecycleCredentialRow | null,
  predecessor: LifecycleCredentialRow | null,
  references: CredentialReferenceRow[],
  expected: AuthorizedCredential
): void {
  if (
    !current ||
    !predecessor ||
    current.status !== "active" ||
    current.rotated_from_provider_credential_id !== predecessor.id ||
    predecessor.status !== "retired" ||
    !predecessor.secret_retention_expires_at ||
    !sameReferences(references, expected.references)
  ) {
    throw conflict(ROLLBACK_UNAVAILABLE);
  }
}

async function rotationCommitIsVisible(
  context: LifecycleContext,
  expected: Awaited<ReturnType<typeof loadAuthorizedCandidate>>
): Promise<boolean | null> {
  try {
    const [candidate, predecessor, candidateReferences, predecessorReferences] = await Promise.all([
      context.store.findLifecycleCredential(context.organizationId, expected.candidate.id),
      context.store.findLifecycleCredential(context.organizationId, expected.predecessor.id),
      context.store.listCredentialReferences(context.organizationId, expected.candidate.id),
      context.store.listCredentialReferences(context.organizationId, expected.predecessor.id),
    ]);
    return (
      candidate?.status === "active" &&
      predecessor?.status === "retired" &&
      predecessorReferences.length === 0 &&
      JSON.stringify(referenceIds(candidateReferences)) ===
        JSON.stringify(referenceIds(expected.references))
    );
  } catch (error) {
    logLifecycleFailure(context.c, "rotation_outcome_read", expected.candidate.id, error);
    return null;
  }
}

async function rollbackCommitIsVisible(
  context: LifecycleContext,
  expected: AuthorizedCredential,
  predecessor: LifecycleCredentialRow
): Promise<boolean | null> {
  try {
    const [current, restored, currentReferences, restoredReferences] = await Promise.all([
      context.store.findLifecycleCredential(context.organizationId, expected.credential.id),
      context.store.findLifecycleCredential(context.organizationId, predecessor.id),
      context.store.listCredentialReferences(context.organizationId, expected.credential.id),
      context.store.listCredentialReferences(context.organizationId, predecessor.id),
    ]);
    return (
      current?.status === "retired" &&
      restored?.status === "active" &&
      currentReferences.length === 0 &&
      JSON.stringify(referenceIds(restoredReferences)) ===
        JSON.stringify(referenceIds(expected.references))
    );
  } catch (error) {
    logLifecycleFailure(context.c, "rollback_outcome_read", expected.credential.id, error);
    return null;
  }
}

async function deactivationCommitIsVisible(
  context: LifecycleContext,
  expected: DeactivationTarget
): Promise<boolean | null> {
  try {
    const credential = await context.store.findLifecycleCredential(
      context.organizationId,
      expected.credential.id
    );
    return (
      credential?.status === "deactivated" &&
      credential.rotated_from_provider_credential_id ===
        expected.credential.rotated_from_provider_credential_id
    );
  } catch (error) {
    logLifecycleFailure(context.c, "deactivation_outcome_read", expected.credential.id, error);
    return null;
  }
}

/**
 * The credential reference a lifecycle check sends under. A Fireblocks check reads the vault its
 * Connections hold; a Privy check compares the account fingerprint the credential row recorded.
 */
type ReplacementCredential =
  | { provider: "privy"; credential: CustodyCredential; credentialFingerprint: string | null }
  | { provider: "fireblocks"; credential: CustodyCredential };

/**
 * The account a replacement is checked against; null when its credential row records no Privy
 * account or its Connections name no single Fireblocks vault.
 */
function replacementAccount(
  replacement: ReplacementCredential,
  references: readonly CredentialReferenceRow[]
): ByokAccountFields | null {
  switch (replacement.provider) {
    case "privy":
      return replacement.credentialFingerprint === null
        ? null
        : { provider: "privy", credentialFingerprint: replacement.credentialFingerprint };
    case "fireblocks": {
      const vaultAccountId = connectionsVaultAccountId(references);
      return vaultAccountId === null ? null : { provider: "fireblocks", vaultAccountId };
    }
    default: {
      const unhandled: never = replacement;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/** The one vault a credential's Fireblocks Connections hold; null when they name no single one. */
function connectionsVaultAccountId(references: readonly CredentialReferenceRow[]): string | null {
  const vaults = new Set(references.map((reference) => reference.fireblocks_vault_account_id));
  return vaults.size === 1 ? [...vaults][0] : null;
}

/**
 * A rotation replaces the credential, never the provider account: a Fireblocks rotation must name
 * the vault its Connections hold. Refused before any candidate row or secret is written.
 */
function assertRotationKeepsAccount(
  registration: ByokRegistration,
  references: readonly CredentialReferenceRow[]
): void {
  switch (registration.provider) {
    case "privy":
      return;
    case "fireblocks":
      if (registration.fields.vaultAccountId !== connectionsVaultAccountId(references)) {
        throw badRequest(ROTATION_VAULT_MISMATCH, { reason: "provider_account_mismatch" });
      }
      return;
    default: {
      const unhandled: never = registration;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/** One live address read per distinct vault, including the primary vault. */
async function checkCredentialReplacement(
  env: Env,
  replacement: ReplacementCredential,
  references: readonly CredentialReferenceRow[],
  wallets: readonly CredentialWalletReferenceRow[]
): Promise<ProviderCredentialRotationResult["rotation"]> {
  const { credential } = replacement;
  const account = replacementAccount(replacement, references);
  if (account === null) return { status: "failed", code: "provider_account_mismatch" };
  const primary = await checkByokCredential(env, credential, account);
  if (primary.status !== "success")
    return primary.status === "failed"
      ? { status: "failed", code: "invalid_credentials" }
      : { status: "retry_unknown", code: "provider_response_unknown" };
  // Privy: the candidate's credential fingerprint must name the same app its Connections hold.
  // Fireblocks never compares credential fingerprints, since a rotation is a new API key by
  // design; its account fingerprint binds the vault address instead.
  if (primary.fingerprint !== uniqueReferenceFingerprint(references))
    return { status: "failed", code: "provider_account_mismatch" };
  if (account.provider !== "fireblocks") return { status: "success" };
  if (!primary.wallet) return { status: "retry_unknown", code: "provider_response_unknown" };
  const addresses = new Map([[account.vaultAccountId, primary.wallet.address]]);
  for (const wallet of wallets) {
    const vaultId = denormalizeFireblocksWalletId(wallet.wallet_id);
    if (!/^\d{1,100}$/.test(vaultId))
      return { status: "failed", code: "provider_account_mismatch" };
    let address = addresses.get(vaultId);
    if (address === undefined) {
      const checked = await checkByokCredential(env, credential, {
        ...account,
        vaultAccountId: vaultId,
      });
      if (checked.status === "failed") return { status: "failed", code: "invalid_credentials" };
      if (checked.status !== "success" || !checked.wallet)
        return { status: "retry_unknown", code: "provider_response_unknown" };
      address = checked.wallet.address;
      addresses.set(vaultId, address);
    }
    if (address !== wallet.public_key)
      return { status: "failed", code: "provider_account_mismatch" };
  }
  return { status: "success" };
}

async function assertCredentialWalletSnapshot(
  context: LifecycleContext,
  store: ProviderCredentialStore,
  credential: LifecycleCredentialRow,
  expected: readonly CredentialWalletReferenceRow[],
  message: string
): Promise<void> {
  if (credential.provider !== "fireblocks") return;
  // Connection rows are already locked, so imports cannot add wallets during cutover.
  const current = await store.listCredentialWalletReferences(
    context.organizationId,
    credential.id,
    { lock: true }
  );
  if (JSON.stringify(current) !== JSON.stringify(expected)) throw conflict(message);
}

function uniqueReferenceFingerprint(references: readonly CredentialReferenceRow[]): string | null {
  const fingerprints = new Set(
    references.map((reference) => reference.provider_account_fingerprint)
  );
  if (fingerprints.size !== 1) return null;
  return fingerprints.values().next().value ?? null;
}

function rotationResult(
  credential: LifecycleCredentialRow,
  status: "success"
): ProviderCredentialRotationResult;
function rotationResult(
  credential: LifecycleCredentialRow,
  status: "failed",
  code: RotationFailureCode
): ProviderCredentialRotationResult;
function rotationResult(
  credential: LifecycleCredentialRow,
  status: "retry_unknown",
  code: "provider_response_unknown"
): ProviderCredentialRotationResult;
function rotationResult(
  credential: LifecycleCredentialRow,
  status: "success" | "failed" | "retry_unknown",
  code?: RotationFailureCode | "provider_response_unknown"
): ProviderCredentialRotationResult {
  const providerCredential = mapProviderCredential(credential);
  if (status === "success") return { providerCredential, rotation: { status } };
  if (status === "retry_unknown") {
    return { providerCredential, rotation: { status, code: "provider_response_unknown" } };
  }
  return { providerCredential, rotation: { status, code: code as RotationFailureCode } };
}

function safeRotationFailureCode(value: string | null): RotationFailureCode | null {
  return value === "invalid_credentials" || value === "provider_account_mismatch" ? value : null;
}

async function rotationFingerprint(
  context: LifecycleContext,
  credentialId: string,
  fields: ByokCredentialFields
): Promise<string> {
  const pepper = context.c.env.CREDENTIAL_FINGERPRINT_PEPPER;
  if (!pepper) throw internalError();
  return hashString(
    JSON.stringify(
      normalizeForFingerprint({
        version: 1,
        operation: "provider_credential_rotation",
        target: { organizationId: context.organizationId, credentialId },
        fields,
      })
    ),
    pepper
  );
}

function prepareRotationSecret(
  c: Context<{ Bindings: Env }>,
  credentialId: string
): StoredCredentialSecret {
  try {
    return prepareGcpCredentialSecret(c.env, credentialId);
  } catch (error) {
    logLifecycleFailure(c, "secret_store_create", credentialId, error);
    throw internalError();
  }
}

async function writeRotationSecret(
  context: LifecycleContext,
  candidateId: string,
  secret: RegistrationSecret,
  target: { secretRef: string; container: RegistrationContainer }
): Promise<StoredCredentialSecret> {
  try {
    const secretVersionRef = await storeRegistrationSecret(
      context.c.env,
      secret,
      target.container,
      target.secretRef
    );
    return { storageBackend: "gcp_secret_manager", secretRef: target.secretRef, secretVersionRef };
  } catch (error) {
    logLifecycleFailure(context.c, "secret_write", candidateId, error);
    if (error instanceof CredentialSecretStoreError && error.code === "UPSTREAM_ERROR") {
      logSecretWriteOrphanRisk(context.c, candidateId, "secret_write_outcome_unknown", error);
      throw providerUnavailable("Credential storage is temporarily unavailable");
    }
    if (!(error instanceof CredentialSecretStoreError) && !(error instanceof AppError)) {
      logSecretWriteOrphanRisk(context.c, candidateId, "secret_write_failed", error);
    }
    throw internalError();
  }
}

function replacementCredential(row: LifecycleCredentialWithSecretRow): ReplacementCredential {
  const credential = byokCredentialRef({
    storageBackend: row.storage_backend,
    secretVersionRef: row.secret_version_ref,
  });
  switch (row.provider) {
    case "fireblocks":
      return { provider: "fireblocks", credential };
    case "privy":
      return {
        provider: "privy",
        credential,
        credentialFingerprint: row.credential_fingerprint,
      };
    default: {
      const unhandled: never = row.provider;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function cleanupTerminalCredential(
  c: Context<{ Bindings: Env }>,
  credential: LifecycleCredentialWithSecretRow
): Promise<void> {
  if (credential.storage_backend !== "gcp_secret_manager" || !credential.secret_version_ref) return;
  try {
    await destroyCredentialVersion(c.env, credential.secret_version_ref);
  } catch {
    logCleanupFailure(c, credential.id, credential.storage_backend);
  }
}

function mapLifecycleCredential(row: LifecycleCredentialRow): LifecycleProviderCredential {
  return { ...mapProviderCredential(row), source: row.source };
}

function logUnresolvedAuditIntent(
  context: LifecycleContext,
  intent: AuditIntent,
  credentialId: string
): void {
  // A visible transition after a failed COMMIT may belong to another request.
  // Keep this intent unresolved until its own transaction outcome is proven.
  logEvent("warn", {
    event: "sdp_api_credential_lifecycle_audit_unresolved",
    provider: intent.entry.metadata?.provider,
    organization_id: context.organizationId,
    project_id: context.projectId,
    provider_credential_id: credentialId,
    audit_intent_id: intent.id,
    request_id: context.c.get("requestId"),
    operation: intent.entry.action,
    reason: "commit_outcome_unknown",
  });
}

function logLifecycleFailure(
  c: Context<{ Bindings: Env }>,
  stage: string,
  credentialId: string,
  cause: unknown
): void {
  if (cause instanceof AppError) return;
  const auth = getAuth(c);
  logEvent("error", {
    event: "sdp_api_credential_lifecycle_failure",
    stage,
    organization_id: auth.organizationId,
    project_id: auth.projectId,
    provider_credential_id: credentialId,
    request_id: c.get("requestId"),
    ...describeError(cause),
  });
}

function logCleanupFailure(
  c: Context<{ Bindings: Env }>,
  credentialId: string,
  storageBackend: "gcp_secret_manager"
): void {
  getLogger().error(
    {
      providerCredentialId: credentialId,
      storageBackend,
      requestId: c.get("requestId"),
      reason: "secret_cleanup_failed",
    },
    "provider_credential_orphan_risk"
  );
}

function logSecretWriteOrphanRisk(
  c: Context<{ Bindings: Env }>,
  credentialId: string,
  reason: "secret_write_outcome_unknown" | "secret_write_failed",
  cause: unknown
): void {
  getLogger().error(
    {
      providerCredentialId: credentialId,
      storageBackend: "gcp_secret_manager",
      requestId: c.get("requestId"),
      reason,
      ...describeError(cause),
    },
    "provider_credential_orphan_risk"
  );
}

async function closeRejectedIntent(
  context: LifecycleContext,
  intent: AuditIntent,
  event: string
): Promise<void> {
  await context.audit.completeCritical(context.c, intent, {
    action: "maintenance",
    resourceType: "audit_ledger",
    resourceId: intent.id,
    status: "failure",
    metadata: { event },
  });
}
