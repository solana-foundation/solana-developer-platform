import { readJsonBody } from "@sdp/custody/http-sender";
import {
  CREDENTIAL_SECRET_VERSION_STATES,
  type CredentialSecretVersionState,
} from "@sdp/types/custody";
import { SAFE_PROXY_ERROR_CODES, type SafeProxyErrorCode } from "@sdp/types/safe-proxy";
import { z } from "zod";
import {
  CredentialSecretStoreError,
  credentialSecretLocation,
} from "@/services/credential-secret-store";
import { safeProxyRoute } from "@/services/custody/signing/safe-proxy-sender";
import type { Env } from "@/types/env";

const CREDENTIAL_ID = /^pcred_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_NUMBER = /^[1-9][0-9]{0,9}$/;
const VERSIONS_SEGMENT = "/versions/";
const ANSWER_MAX_BYTES = 64 * 1024;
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
const errorAnswer = z.object({ error: z.enum(SAFE_PROXY_ERROR_CODES) });

function invalidRef(message: string): CredentialSecretStoreError {
  return new CredentialSecretStoreError(message, "INVALID_SECRET_REF");
}

function upstream(message: string): CredentialSecretStoreError {
  return new CredentialSecretStoreError(message, "UPSTREAM_ERROR");
}

function credentialIdOf(env: Env, secretRef: string): string {
  const { projectId, secretPrefix } = credentialSecretLocation(env);
  const head = `projects/${projectId}/secrets/${secretPrefix}-`;
  const credentialId = secretRef.startsWith(head) ? secretRef.slice(head.length) : "";
  if (!CREDENTIAL_ID.test(credentialId)) {
    throw invalidRef("Credential secret ref is outside this deployment's credentials");
  }
  return credentialId;
}

function versionNumberOf(secretRef: string, versionRef: string): string {
  const head = `${secretRef}${VERSIONS_SEGMENT}`;
  const version = versionRef.startsWith(head) ? versionRef.slice(head.length) : "";
  if (!VERSION_NUMBER.test(version)) {
    throw invalidRef("Credential version ref is outside the credential's secret");
  }
  return version;
}

function secretRefOf(versionRef: string): string {
  const index = versionRef.lastIndexOf(VERSIONS_SEGMENT);
  if (index <= 0) throw invalidRef("Credential version ref names no version");
  return versionRef.slice(0, index);
}

function refusal(status: number, code: SafeProxyErrorCode | null): CredentialSecretStoreError {
  const message = `Safe Proxy refused the credential request (${status} ${code ?? "without an error code"})`;
  if (
    code === "sdp_safe_proxy_not_found" ||
    code === "sdp_safe_proxy_credential_version_destroyed"
  ) {
    return new CredentialSecretStoreError(message, "MISSING_SECRET");
  }
  if (code !== null && REFUSED_BEFORE_STORE.has(status)) {
    return new CredentialSecretStoreError(message, "INVALID_CONFIGURATION");
  }
  return upstream(message);
}

async function send(
  env: Env,
  path: string,
  request: CredentialRequest,
  signal?: AbortSignal
): Promise<Response> {
  const route = safeProxyRoute(env);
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
        throw new Error(`Unhandled credential request: ${JSON.stringify(unhandled)}`);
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
    body = await readJsonBody(response, ANSWER_MAX_BYTES);
  } catch {
    throw upstream(`Safe Proxy credential answer (${response.status}) could not be read`);
  }
  if (response.status !== status) {
    const error = errorAnswer.safeParse(body);
    throw refusal(response.status, error.success ? error.data.error : null);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw upstream(`Safe Proxy credential answer (${response.status}) has an unexpected shape`);
  }
  return parsed.data;
}

async function versionWrite(
  env: Env,
  secretRef: string,
  path: string,
  body: PrivyCredentialWrite | FireblocksKeyJoin
): Promise<string> {
  const { ref } = await answer(await send(env, path, { kind: "write", body }), 201, refAnswer);
  versionNumberOf(secretRef, ref);
  return ref;
}

export async function createCredential(
  env: Env,
  secretRef: string,
  write: PrivyCredentialWrite
): Promise<string> {
  return versionWrite(env, secretRef, credentialIdOf(env, secretRef), write);
}

export async function addCredentialVersion(
  env: Env,
  secretRef: string,
  write: PrivyCredentialWrite
): Promise<string> {
  return versionWrite(env, secretRef, `${credentialIdOf(env, secretRef)}/versions`, write);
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
  versionNumberOf(secretRef, generated.ref);
  return generated;
}

export async function joinFireblocksApiKey(
  env: Env,
  secretRef: string,
  keyVersionRef: string,
  apiKey: string
): Promise<string> {
  versionNumberOf(secretRef, keyVersionRef);
  return versionWrite(env, secretRef, `${credentialIdOf(env, secretRef)}/versions`, {
    provider: "fireblocks",
    secretRef: keyVersionRef,
    payload: { apiKey },
  });
}

export async function listCredentialVersions(
  env: Env,
  secretRef: string,
  signal?: AbortSignal
): Promise<CredentialVersion[]> {
  const credentialId = credentialIdOf(env, secretRef);
  let listed: z.infer<typeof versionsAnswer>;
  try {
    listed = await answer(
      await send(env, `${credentialId}/versions`, { kind: "read" }, signal),
      200,
      versionsAnswer
    );
  } catch (error) {
    if (error instanceof CredentialSecretStoreError && error.code === "MISSING_SECRET") return [];
    throw error;
  }
  for (const version of listed.versions) versionNumberOf(secretRef, version.ref);
  return listed.versions;
}

export async function destroyCredentialVersion(
  env: Env,
  versionRef: string,
  signal?: AbortSignal
): Promise<void> {
  const secretRef = secretRefOf(versionRef);
  const credentialId = credentialIdOf(env, secretRef);
  const version = versionNumberOf(secretRef, versionRef);
  const destroyed = await answer(
    await send(env, `${credentialId}/versions/${version}/destroy`, { kind: "action" }, signal),
    200,
    versionAnswer
  );
  if (destroyed.ref !== versionRef || destroyed.state !== "destroyed") {
    throw upstream("Safe Proxy did not confirm the version destroyed");
  }
}
