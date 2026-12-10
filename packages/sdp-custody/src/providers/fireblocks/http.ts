import { z } from "zod";
import type { ProviderResponse } from "#/provider";
import { sha256Hex } from "#/shared/common";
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
