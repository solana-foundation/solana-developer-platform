import { custodyClusterConfig } from "#/cluster-config";
import { createHttpSender } from "#/http-sender";
import type { Sender } from "#/provider";
import { fireblocksIdempotencyKey, importFireblocksKey, signFireblocksJwt } from "./http";

export interface FireblocksCredential {
  apiKey: string;
  apiSecretPem: string;
}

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
  return async (request, signal) =>
    send(
      request.idempotencyKey === undefined
        ? request
        : { ...request, idempotencyKey: await fireblocksIdempotencyKey(request.idempotencyKey) },
      signal
    );
}
