import { createHash } from "node:crypto";
import { FireblocksApiError } from "@sdp/custody/providers/fireblocks/http";
import { listFireblocksVaults } from "@sdp/custody/providers/fireblocks/vaults";
import {
  type ByokCustodyProvider,
  isCredentialSecretVersionLive,
  isProviderCredentialCreationInProgress,
  type ProviderCredentialStatus,
} from "@sdp/types/custody";
import { normalizeStoredTimestamp } from "@sdp/types/timestamps";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import {
  type FireblocksCsrAttemptRow,
  type FireblocksCsrPublicRow,
  FireblocksCsrRepository,
  type FireblocksCsrScope,
} from "@/db/repositories/fireblocks-csr.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import {
  badRequest,
  conflict,
  forbidden,
  internalError,
  notFound,
  providerUnavailable,
} from "@/lib/errors";
import { enforceMeteredQuota } from "@/middleware/metered-quota";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import {
  CredentialSecretStoreError,
  prepareGcpCredentialSecret,
} from "@/services/credential-secret-store";
import {
  admitByokCustodySetup,
  refuseCustodySetup,
} from "@/services/provider-availability.service";
import { ProviderCredentialStore } from "@/services/stores/provider-credential.store";
import type { Env } from "@/types/env";
import {
  type ByokCredentialFields,
  fireblocksRegistrationSchema,
  privyAuthenticationSchema,
} from "./byok-credential";
import {
  addCredentialVersion,
  type CredentialCleanupContext,
  createCredential,
  destroyCredentialVersion,
  generateFireblocksKey,
  joinFireblocksApiKey,
  listCredentialVersions,
  type PrivyCredentialWrite,
} from "./safe-proxy-credentials";
import { providerCheckSender } from "./signing/admitted-signer";

type AppContext = Context<{ Bindings: Env }>;
const MAX_PENDING_CSRS = 5;
const PENDING_CSR_LIMIT_MESSAGE =
  "Finish an existing Fireblocks registration before generating another CSR";
const INCOMPLETE_CSR_MESSAGE =
  "This Idempotency-Key belongs to a CSR request that did not complete; retry with a new key";
const VAULTS_UNAVAILABLE_MESSAGE =
  "Could not load Fireblocks vaults. Check your workspace connection and try again.";
const EXPIRED_CSR_BATCH = 100;

export interface FireblocksCsr {
  id: string;
  csrPem: string;
  expiresAt: string;
}
function publicCsr(row: FireblocksCsrPublicRow): FireblocksCsr {
  return { id: row.id, csrPem: row.csr_pem, expiresAt: normalizeStoredTimestamp(row.expires_at) };
}
export async function admitFireblocksRegistration(c: AppContext) {
  const auth = getAuth(c);
  if (!auth.userId || !c.get("clerk"))
    throw forbidden("Credential administration requires a signed-in user");
  const scope = { organizationId: auth.organizationId, projectId: requireProjectId(c) };
  const admission = await admitByokCustodySetup(c.env, getDb(c.env), scope, "fireblocks");
  if (!admission.admitted) throw refuseCustodySetup(admission);
  return { ...scope, userId: auth.userId };
}

/** Reloads public onboarding material only; this endpoint never reads a key. */
export async function getPendingFireblocksCsr(c: AppContext): Promise<FireblocksCsr | null> {
  const scope = await admitFireblocksRegistration(c);
  const row = await new FireblocksCsrRepository(getDb(c.env)).getPending(scope);
  return row ? publicCsr(row) : null;
}

/** Dedicated RSA-4096 key per setup attempt, scoped to one organization and project. */
export async function createFireblocksCsr(
  c: AppContext,
  idempotencyKey: string
): Promise<FireblocksCsr> {
  const scope = await admitFireblocksRegistration(c);
  const csrs = new FireblocksCsrRepository(getDb(c.env));
  const attempt =
    (await csrs.getAttempt(scope, idempotencyKey)) ?? (await reserveCsr(c, scope, idempotencyKey));
  switch (attempt.status) {
    case "generating":
      return generateCsr(c, scope, idempotencyKey, attempt);
    case "active":
      if (attempt.csr_pem === null) throw internalError();
      return publicCsr({ ...attempt, csr_pem: attempt.csr_pem });
    case "archived":
      if (attempt.csr_pem === null) throw conflict(INCOMPLETE_CSR_MESSAGE);
      return publicCsr({ ...attempt, csr_pem: attempt.csr_pem });
    default: {
      const unhandled: never = attempt.status;
      throw new Error(`Unhandled Fireblocks CSR status: ${String(unhandled)}`);
    }
  }
}

async function reserveCsr(
  c: AppContext,
  scope: FireblocksCsrScope & { userId: string },
  idempotencyKey: string
): Promise<FireblocksCsrAttemptRow> {
  await enforceMeteredQuota(c, { name: "fireblocks-csr", actorMax: 3, orgMax: 10 });
  return getDb(c.env).transaction(async (tx) => {
    if (
      !(await new ProviderCredentialStore(tx).lockAuthorizedProjects(
        scope.organizationId,
        scope.userId,
        [scope.projectId]
      ))
    )
      throw forbidden("Requested project is not accessible");
    const csrs = new FireblocksCsrRepository(tx);
    const raced = await csrs.getAttempt(scope, idempotencyKey);
    if (raced) return raced;
    if ((await csrs.countOpen(scope)) >= MAX_PENDING_CSRS) {
      throw conflict(PENDING_CSR_LIMIT_MESSAGE);
    }
    const reserved = await csrs.reserve(scope, {
      id: newCsrId(),
      idempotencyKey,
      providerCredentialId: csrCredentialId(scope, idempotencyKey),
      userId: scope.userId,
    });
    if (!reserved) throw internalError();
    return reserved;
  });
}

async function generateCsr(
  c: AppContext,
  scope: FireblocksCsrScope & { userId: string },
  idempotencyKey: string,
  attempt: FireblocksCsrAttemptRow
): Promise<FireblocksCsr> {
  if (attempt.expired) throw conflict(INCOMPLETE_CSR_MESSAGE);
  const db = getDb(c.env);
  const csrs = new FireblocksCsrRepository(db);
  const audit = new AuditService(db);
  const intent = await audit.beginCritical(c, {
    organizationId: scope.organizationId,
    userId: scope.userId,
    action: "create",
    resourceType: "provider_credential",
    resourceId: attempt.id,
    metadata: { event: "fireblocks_csr_generation_started", projectId: scope.projectId },
  });
  const generated = await generateCsrKey(
    c,
    prepareCsrSecretRef(c.env, attempt.provider_credential_id),
    attempt.provider_credential_id
  );
  if (generated.kind === "key_discarded") {
    // The row stays open, so expiry cleanup still owns the stored key, until its destruction is
    // confirmed.
    await destroyDiscardedKey(c.env, attempt.provider_credential_id);
    await csrs.abandon(scope, attempt.id);
    throw conflict(INCOMPLETE_CSR_MESSAGE);
  }
  const activated = await csrs.activate(scope, attempt.id, {
    csrPem: generated.csrPem,
    keyVersionRef: generated.ref,
  });
  if (activated) {
    await audit.completeCritical(c, intent, {
      metadata: { event: "fireblocks_csr_generated", signingKeyId: activated.id },
    });
    return publicCsr(activated);
  }
  const settled = await csrs.getAttempt(scope, idempotencyKey);
  if (settled?.status !== "active" || settled.csr_pem === null) {
    throw conflict(INCOMPLETE_CSR_MESSAGE);
  }
  await audit.completeCritical(c, intent, {
    action: "maintenance",
    resourceType: "audit_ledger",
    resourceId: intent.id,
    status: "success",
    metadata: { event: "fireblocks_csr_generation_replayed" },
  });
  return publicCsr({ ...settled, csr_pem: settled.csr_pem });
}

function csrCredentialId(scope: FireblocksCsrScope, idempotencyKey: string): string {
  const bytes = createHash("sha256")
    .update(JSON.stringify([scope.organizationId, scope.projectId, idempotencyKey]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `pcred_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function newCsrId(): string {
  return `fbcsr_${crypto.randomUUID()}`;
}

function newCredentialId(): string {
  return `pcred_${crypto.randomUUID()}`;
}

function prepareCsrSecretRef(env: Env, providerCredentialId: string): string {
  const { secretRef } = prepareGcpCredentialSecret(env, providerCredentialId);
  if (!secretRef) throw internalError();
  return secretRef;
}

async function generateCsrKey(
  c: AppContext,
  secretRef: string,
  providerCredentialId: string
): Promise<{ kind: "generated"; ref: string; csrPem: string } | { kind: "key_discarded" }> {
  try {
    return { kind: "generated", ...(await generateFireblocksKey(c.env, secretRef)) };
  } catch (error) {
    if (error instanceof CredentialSecretStoreError) {
      switch (error.code) {
        case "SECRET_EXISTS":
          return { kind: "key_discarded" };
        case "UPSTREAM_ERROR":
          throw providerUnavailable("Credential storage is temporarily unavailable");
        default:
          break;
      }
    }
    getLogger().error(
      {
        providerCredentialId,
        provider: "fireblocks",
        requestId: c.get("requestId"),
        ...describeError(error),
      },
      "fireblocks_csr_generation_failed"
    );
    throw internalError();
  }
}

async function destroyDiscardedKey(env: Env, providerCredentialId: string): Promise<void> {
  try {
    await destroyEveryVersion(env, providerCredentialId);
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "UPSTREAM_ERROR") {
      throw providerUnavailable("Credential storage is temporarily unavailable");
    }
    throw error;
  }
}

export type RegistrationSecret =
  | { provider: "privy"; write: PrivyCredentialWrite }
  | { provider: "fireblocks"; credentialId: string; keyVersionRef: string; apiKey: string };

export async function resolveRegistrationSecret(
  c: AppContext,
  provider: ByokCustodyProvider,
  fields: ByokCredentialFields,
  idempotencyKey: string
): Promise<RegistrationSecret> {
  if (provider === "privy") {
    const privy = privyAuthenticationSchema.safeParse(fields);
    if (!privy.success) throw badRequest("Invalid provider credential fields");
    return { provider, write: { provider, payload: privy.data } };
  }
  const parsed = fireblocksRegistrationSchema.safeParse(fields);
  if (!parsed.success) throw badRequest("Use a generated Fireblocks CSR to register an API user");
  const input = parsed.data;
  // These are public identifiers, not a password. Store their canonical identity
  // directly: exact replay equality needs neither a password hash nor a digest.
  const fingerprint = JSON.stringify([
    c.req.path,
    idempotencyKey,
    input.signingKeyId,
    input.apiKey,
    input.vaultAccountId,
  ]);
  const scope = await admitFireblocksRegistration(c);
  const row = await new FireblocksCsrRepository(getDb(c.env)).claimForRegistration(
    scope,
    input.signingKeyId,
    fingerprint
  );
  if (!row) throw notFound("Available Fireblocks CSR");
  return {
    provider,
    credentialId: row.provider_credential_id,
    keyVersionRef: row.key_version_ref,
    apiKey: input.apiKey,
  };
}

export interface RegistrationContainer {
  credentialId: string;
  existingSecretRef: string | null;
}

export async function registrationContainer(
  registration: RegistrationSecret,
  predecessorContainer: () => Promise<string | null>
): Promise<RegistrationContainer> {
  switch (registration.provider) {
    case "privy":
      return { credentialId: newCredentialId(), existingSecretRef: await predecessorContainer() };
    case "fireblocks":
      return { credentialId: registration.credentialId, existingSecretRef: null };
    default: {
      const unhandled: never = registration;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

export async function storeRegistrationSecret(
  env: Env,
  secret: RegistrationSecret,
  container: RegistrationContainer,
  secretRef: string
): Promise<string> {
  switch (secret.provider) {
    case "privy":
      return container.existingSecretRef === null
        ? createCredential(env, secretRef, secret.write)
        : addCredentialVersion(env, container.existingSecretRef, secret.write);
    case "fireblocks":
      if (container.existingSecretRef !== null) throw internalError();
      return joinFireblocksApiKey(env, secretRef, secret.keyVersionRef, secret.apiKey);
    default: {
      const unhandled: never = secret;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/** Archive the CSR only after the credential lifecycle durably owns its key's secret. */
export async function retireFireblocksCsr(
  c: AppContext,
  fields: ByokCredentialFields,
  credential: { id: string; status: ProviderCredentialStatus }
): Promise<void> {
  if (!("signingKeyId" in fields) || isProviderCredentialCreationInProgress(credential.status))
    return;
  const auth = getAuth(c);
  await new FireblocksCsrRepository(getDb(c.env)).retire(
    { organizationId: auth.organizationId, projectId: requireProjectId(c) },
    fields.signingKeyId,
    credential.id
  );
}

/** Called by the existing secret-retirement worker; bounded and idempotent. */
export async function eraseExpiredFireblocksCsrs(
  env: Env,
  options: { deadlineMs: number }
): Promise<void> {
  if (!Number.isFinite(options.deadlineMs)) throw new Error("Cleanup deadline must be finite");
  const signal = AbortSignal.timeout(
    Math.max(1, Math.ceil(options.deadlineMs - performance.now()))
  );
  const csrs = new FireblocksCsrRepository(getDb(env));
  for (const row of await csrs.listExpired(EXPIRED_CSR_BATCH)) {
    if (signal.aborted) return;
    try {
      if (!row.registered)
        await destroyEveryVersion(env, row.provider_credential_id, {
          signal,
          organizationId: row.organization_id,
        });
      await csrs.archiveExpired(row.id);
    } catch (error) {
      getLogger().error(
        {
          organizationId: row.organization_id,
          signingKeyId: row.id,
          providerCredentialId: row.provider_credential_id,
          provider: "fireblocks",
          reason: "secret_cleanup_failed",
          ...describeError(error),
        },
        "provider_credential_orphan_risk"
      );
    }
  }
}

async function destroyEveryVersion(
  env: Env,
  providerCredentialId: string,
  cleanup?: CredentialCleanupContext
): Promise<void> {
  const secretRef = prepareCsrSecretRef(env, providerCredentialId);
  for (const version of await listCredentialVersions(env, secretRef, cleanup)) {
    if (isCredentialSecretVersionLive(version.state)) {
      await destroyCredentialVersion(env, version.ref, cleanup);
    }
  }
}

/** Authenticated discovery uses only this project's unconsumed registration key. */
export async function discoverFireblocksVaults(
  c: AppContext,
  input: {
    signingKeyId: string;
    apiKey: string;
    after?: string;
    namePrefix?: string;
  }
) {
  const scope = await admitFireblocksRegistration(c);
  await enforceMeteredQuota(c, { name: "fireblocks-vault-discovery", actorMax: 30, orgMax: 100 });
  const row = await new FireblocksCsrRepository(getDb(c.env)).getForDiscovery(
    scope,
    input.signingKeyId
  );
  if (!row) throw notFound("Available Fireblocks CSR");
  try {
    const sender = await providerCheckSender(c.env, {
      provider: "fireblocks",
      credential: {
        mode: "byok_generated_key",
        ref: row.key_version_ref,
        fireblocksApiKey: input.apiKey,
      },
    });
    return await listFireblocksVaults(sender, {
      after: input.after,
      namePrefix: input.namePrefix,
    });
  } catch (error) {
    if (error instanceof FireblocksApiError && [401, 403].includes(error.status))
      throw badRequest(
        "Fireblocks could not authorize this API user. Confirm the CSR registration is approved, the API user ID is correct, and this server's IP is allowed."
      );
    throw providerUnavailable(VAULTS_UNAVAILABLE_MESSAGE);
  }
}
