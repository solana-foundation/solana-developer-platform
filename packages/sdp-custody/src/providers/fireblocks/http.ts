import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";
import { custodyClusterConfig } from "#/cluster-config";
import type { ProviderResponse } from "#/provider";
import { parseJsonResponse, sha256Hex } from "#/shared/common";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";

export class FireblocksApiError extends SigningError {
  constructor(
    readonly status: number,
    readonly providerCode?: number,
    readonly requestId?: string
  ) {
    super(
      `Fireblocks API request failed (HTTP ${status}${providerCode === undefined ? "" : `, code ${providerCode}`})`,
      [401, 403, 404].includes(status) ? "PROVIDER_CREDENTIAL_INVALID" : "PROVIDER_NOT_CONFIGURED"
    );
  }
}

const fireblocksErrorCodeSchema = z.object({
  code: z.union([
    z.number(),
    z
      .string()
      .regex(/^-?\d{1,10}$/)
      .transform(Number),
  ]),
});

/** Fireblocks' numeric error code in an answer, never its text. */
export function fireblocksErrorCode(response: ProviderResponse): number | undefined {
  const parsed = fireblocksErrorCodeSchema.safeParse(response.body);
  return parsed.success && Number.isSafeInteger(parsed.data.code) ? parsed.data.code : undefined;
}

/** Fireblocks' limit on an idempotency key. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 40;

/**
 * The idempotency key Fireblocks is sent for one of SDP's. A longer key is hashed whole, so
 * retries stay stable and distinct keys stay distinct; a key that fits is sent as it is.
 */
export async function fireblocksIdempotencyKey(key: string): Promise<string> {
  return key.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ? (await sha256Hex(key)).slice(0, MAX_IDEMPOTENCY_KEY_LENGTH)
    : key;
}

interface FireblocksRequestParams {
  apiKey: string;
  apiSecretPem: string;
  method: "GET" | "POST";
  uri: string;
  body?: unknown;
  allowStatuses?: number[];
  idempotencyKey?: string;
}

export async function fireblocksRequest<T>(
  runtime: CustodyProvisioningRuntime,
  params: FireblocksRequestParams
): Promise<T> {
  const idempotencyKey =
    params.idempotencyKey === undefined
      ? undefined
      : await fireblocksIdempotencyKey(params.idempotencyKey);
  const bodyStr = params.body ? JSON.stringify(params.body) : "";
  const token = await createFireblocksJwt(
    runtime,
    params.apiKey,
    params.apiSecretPem,
    params.uri,
    bodyStr
  );

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "X-API-Key": params.apiKey,
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (params.body) headers["Content-Type"] = "application/json";
  const response = await runtime.fetch(`${custodyClusterConfig().fireblocks.origin}${params.uri}`, {
    method: params.method,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers,
    body: params.body ? bodyStr : undefined,
  });

  if (!response.ok && !(params.allowStatuses ?? []).includes(response.status)) {
    // Keep diagnostic identifiers, never arbitrary provider text or response bodies.
    const error = await response.json().catch(() => null);
    const requestId = response.headers.get("x-request-id");
    throw new FireblocksApiError(
      response.status,
      fireblocksErrorCode({ status: response.status, body: error }),
      requestId && /^[a-zA-Z0-9:_-]{1,128}$/.test(requestId) ? requestId : undefined
    );
  }

  return parseJsonResponse<T>(response);
}

async function createFireblocksJwt(
  runtime: CustodyProvisioningRuntime,
  apiKey: string,
  privateKeyPem: string,
  uri: string,
  body: string
): Promise<string> {
  return signFireblocksJwt(
    await importFireblocksKey(privateKeyPem),
    apiKey,
    uri,
    body,
    runtime.now()
  );
}

export function importFireblocksKey(privateKeyPem: string): Promise<CryptoKey> {
  return importPKCS8(privateKeyPem, "RS256");
}

/** The token one Fireblocks request carries: it names the path and the hash of the exact body sent. */
export async function signFireblocksJwt(
  privateKey: CryptoKey,
  apiKey: string,
  uri: string,
  body: string,
  nowMs: number
): Promise<string> {
  const bodyHash = await sha256Hex(body);
  const nonce = crypto.randomUUID();
  const now = Math.floor(nowMs / 1000);

  return new SignJWT({ bodyHash, nonce, uri })
    .setProtectedHeader({ alg: "RS256" })
    .setSubject(apiKey)
    .setIssuedAt(now)
    .setExpirationTime(now + 30)
    .sign(privateKey);
}
