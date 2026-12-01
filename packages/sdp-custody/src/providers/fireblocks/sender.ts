import { custodyClusterConfig } from "#/cluster-config";
import { createHttpSender } from "#/http-sender";
import type { Sender } from "#/provider";
import { sha256Hex } from "#/shared/common";
import { importFireblocksKey, signFireblocksJwt } from "./http";

export interface FireblocksCredential {
  apiKey: string;
  apiSecretPem: string;
}

/** Fireblocks' limit on an idempotency key. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 40;

/**
 * Sends Fireblocks requests from this process, each authenticated with a token signed by the API
 * user's key over that request's path and body. Rejects when the key is not a usable private key.
 */
export async function createFireblocksSender({
  apiKey,
  apiSecretPem,
}: FireblocksCredential): Promise<Sender> {
  const privateKey = await importFireblocksKey(apiSecretPem);
  const send = createHttpSender({
    origin: () => custodyClusterConfig().fireblocks.origin,
    headers: async ({ path, body }) => ({
      Authorization: `Bearer ${await signFireblocksJwt(privateKey, apiKey, path, body, Date.now())}`,
      "X-API-Key": apiKey,
    }),
    idempotencyKeyHeader: "Idempotency-Key",
  });
  return async (request, signal) => {
    const key = request.idempotencyKey;
    // A longer key is hashed whole, so retries stay stable and distinct keys stay distinct.
    return send(
      key !== undefined && key.length > MAX_IDEMPOTENCY_KEY_LENGTH
        ? {
            ...request,
            idempotencyKey: (await sha256Hex(key)).slice(0, MAX_IDEMPOTENCY_KEY_LENGTH),
          }
        : request,
      signal
    );
  };
}
