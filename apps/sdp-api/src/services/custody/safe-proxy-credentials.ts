import { readJsonBody } from "@sdp/custody/http-sender";
import {
  CREDENTIAL_SECRET_VERSION_STATES,
  type CredentialSecretVersionState,
  isCredentialSecretVersionLive,
} from "@sdp/types/custody";
import {
  SAFE_PROXY_CREDENTIAL_ID_PATTERN,
  SAFE_PROXY_VERSION_NUMBER_PATTERN,
  type SafeProxyErrorCode,
} from "@sdp/types/safe-proxy";
import { z } from "zod";
import { getLogger } from "@/runtime/logger";
import {
  CredentialSecretStoreError,
  credentialSecretLocation,
} from "@/services/credential-secret-store";
import {
  SAFE_PROXY_ANSWER_MAX_BYTES,
  safeProxyErrorSchema,
  safeProxyRoute,
} from "@/services/custody/signing/safe-proxy-sender";
import type { Env } from "@/types/env";

const SECRET_REF = /^projects\/[^/]+\/secrets\/([^/]+)$/;
const VERSION_REF = /^(projects\/[^/]+\/secrets\/[^/]+)\/versions\/([^/]+)$/;
const REQUEST_TIMEOUT_MS = 25_000;
const REFUSED_BEFORE_STORE: ReadonlySet<number> = new Set([400, 401, 403, 413]);

export interface CredentialVersion {
  ref: string;
  state: CredentialSecretVersionState;
}

export interface PrivyCredentialWrite {
  provider: "privy";
  payload: { appId: string; appSecret: string };
}

interface FireblocksKeyJoin {
  provider: "fireblocks";
  secretRef: string;
  payload: { apiKey: string };
}

interface VersionRef {
  credentialId: string;
  version: string;
}

/** Cleanup jobs run across tenants. The row owner is used only for request telemetry. */
export interface CredentialCleanupContext {
  organizationId: string;
  signal?: AbortSignal;
}

type CredentialRequest =
  | { kind: "read" }
  | { kind: "action" }
  | { kind: "write"; body: PrivyCredentialWrite | FireblocksKeyJoin | { provider: "fireblocks" } };

const refAnswer = z.object({ ref: z.string() });
const generatedAnswer = z.object({ ref: z.string(), csrPem: z.string().min(1) });
const versionAnswer = z.object({
  ref: z.string(),
  state: z.enum(CREDENTIAL_SECRET_VERSION_STATES),
});
const versionsAnswer = z.object({ versions: z.array(versionAnswer) });

function invalidRef(message: string): CredentialSecretStoreError {
  return new CredentialSecretStoreError(message, "INVALID_SECRET_REF");
}

function upstream(message: string): CredentialSecretStoreError {
  return new CredentialSecretStoreError(message, "UPSTREAM_ERROR");
}

function credentialIdOf(env: Env, secretRef: string): string {
  const { secretPrefix } = credentialSecretLocation(env);
  const head = `${secretPrefix}-`;
  const secret = SECRET_REF.exec(secretRef)?.[1];
  if (secret === undefined || !secret.startsWith(head)) {
    throw invalidRef("Credential secret ref is outside this deployment's credentials");
  }
  const credentialId = secret.slice(head.length);
  if (!SAFE_PROXY_CREDENTIAL_ID_PATTERN.test(credentialId)) {
    throw invalidRef("Credential secret ref is outside this deployment's credentials");
  }
  return credentialId;
}

function versionRefOf(env: Env, versionRef: string): VersionRef {
  const match = VERSION_REF.exec(versionRef);
  const secretRef = match?.[1];
  const version = match?.[2];
  if (
    secretRef === undefined ||
    version === undefined ||
    !SAFE_PROXY_VERSION_NUMBER_PATTERN.test(version)
  ) {
    throw invalidRef("Credential version ref names no version");
  }
  return { credentialId: credentialIdOf(env, secretRef), version };
}

function isVersionOf(env: Env, credentialId: string, versionRef: string): boolean {
  try {
    return versionRefOf(env, versionRef).credentialId === credentialId;
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "INVALID_SECRET_REF") {
      return false;
    }
    throw error;
  }
}

function refusal(status: number, code: SafeProxyErrorCode | null): CredentialSecretStoreError {
  const message = `Safe Proxy refused the credential request (${status} ${code ?? "without an error code"})`;
  if (
    code === "sdp_safe_proxy_credential_not_found" ||
    code === "sdp_safe_proxy_credential_version_destroyed"
  ) {
    return new CredentialSecretStoreError(message, "MISSING_SECRET");
  }
  if (code === "sdp_safe_proxy_credential_exists") {
    return new CredentialSecretStoreError(message, "SECRET_EXISTS");
  }
  if (code !== null && code !== "sdp_safe_proxy_not_found" && REFUSED_BEFORE_STORE.has(status)) {
    return new CredentialSecretStoreError(message, "INVALID_CONFIGURATION");
  }
  return upstream(message);
}

async function send(
  env: Env,
  path: string,
  request: CredentialRequest,
  cleanup?: CredentialCleanupContext
): Promise<Response> {
  const route = safeProxyRoute(env, cleanup?.organizationId);
  const signal = cleanup?.signal;
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const url = `${route.origin}/credentials/${path}`;
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const headers = await route.callerHeaders();
    switch (request.kind) {
      case "read":
        return await fetch(url, { method: "GET", headers, signal: bounded });
      case "action":
        return await fetch(url, { method: "POST", headers, signal: bounded });
      case "write":
        return await fetch(url, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(request.body),
          signal: bounded,
        });
      default: {
        const unhandled: never = request;
        throw new Error(`Unhandled credential request: ${String(unhandled)}`);
      }
    }
  } catch {
    throw upstream("Safe Proxy credential request failed before an answer");
  }
}

async function answer<Schema extends z.ZodType>(
  response: Response,
  status: number,
  schema: Schema
): Promise<z.infer<Schema>> {
  let body: unknown;
  try {
    body = await readJsonBody(response, SAFE_PROXY_ANSWER_MAX_BYTES);
  } catch {
    throw upstream(`Safe Proxy credential answer (${response.status}) could not be read`);
  }
  if (response.status !== status) {
    const error = safeProxyErrorSchema.safeParse(body);
    throw refusal(response.status, error.success ? error.data.error : null);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw upstream(`Safe Proxy credential answer (${response.status}) has an unexpected shape`);
  }
  return parsed.data;
}

function writtenVersion(env: Env, credentialId: string, answeredRef: string): string {
  if (isVersionOf(env, credentialId, answeredRef)) return answeredRef;
  getLogger().error(
    {
      providerCredentialId: credentialId,
      reason: "secret_write_answer_unrecognized",
    },
    "provider_credential_orphan_risk"
  );
  throw upstream("Safe Proxy answered a version outside the credential's secret");
}

async function versionWrite(
  env: Env,
  credentialId: string,
  path: string,
  body: PrivyCredentialWrite | FireblocksKeyJoin
): Promise<string> {
  const { ref } = await answer(await send(env, path, { kind: "write", body }), 201, refAnswer);
  return writtenVersion(env, credentialId, ref);
}

export async function createCredential(
  env: Env,
  secretRef: string,
  write: PrivyCredentialWrite
): Promise<string> {
  const credentialId = credentialIdOf(env, secretRef);
  return versionWrite(env, credentialId, credentialId, write);
}

export async function addCredentialVersion(
  env: Env,
  secretRef: string,
  write: PrivyCredentialWrite
): Promise<string> {
  const credentialId = credentialIdOf(env, secretRef);
  return versionWrite(env, credentialId, `${credentialId}/versions`, write);
}

export async function generateFireblocksKey(
  env: Env,
  secretRef: string
): Promise<{ ref: string; csrPem: string }> {
  const credentialId = credentialIdOf(env, secretRef);
  const generated = await answer(
    await send(env, `${credentialId}/generate`, {
      kind: "write",
      body: { provider: "fireblocks" },
    }),
    201,
    generatedAnswer
  );
  return { ref: writtenVersion(env, credentialId, generated.ref), csrPem: generated.csrPem };
}

export async function joinFireblocksApiKey(
  env: Env,
  secretRef: string,
  keyVersionRef: string,
  apiKey: string
): Promise<string> {
  const credentialId = credentialIdOf(env, secretRef);
  if (versionRefOf(env, keyVersionRef).credentialId !== credentialId) {
    throw invalidRef("Credential version ref is outside the credential's secret");
  }
  return versionWrite(env, credentialId, `${credentialId}/versions`, {
    provider: "fireblocks",
    secretRef: keyVersionRef,
    payload: { apiKey },
  });
}

export async function listCredentialVersions(
  env: Env,
  secretRef: string,
  cleanup?: CredentialCleanupContext
): Promise<CredentialVersion[]> {
  const credentialId = credentialIdOf(env, secretRef);
  let listed: z.infer<typeof versionsAnswer>;
  try {
    listed = await answer(
      await send(env, `${credentialId}/versions?live=true`, { kind: "read" }, cleanup),
      200,
      versionsAnswer
    );
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "MISSING_SECRET") return [];
    throw error;
  }
  for (const version of listed.versions) {
    if (!isVersionOf(env, credentialId, version.ref)) {
      throw upstream("Safe Proxy listed a version outside the credential's secret");
    }
  }
  return listed.versions;
}

export async function destroyCredentialVersion(
  env: Env,
  versionRef: string,
  cleanup?: CredentialCleanupContext
): Promise<void> {
  const { credentialId, version } = versionRefOf(env, versionRef);
  const destroyed = await answer(
    await send(env, `${credentialId}/versions/${version}/destroy`, { kind: "action" }, cleanup),
    200,
    versionAnswer
  );
  if (
    !isVersionOf(env, credentialId, destroyed.ref) ||
    versionRefOf(env, destroyed.ref).version !== version ||
    isCredentialSecretVersionLive(destroyed.state)
  ) {
    throw upstream("Safe Proxy did not confirm the version destroyed");
  }
}
