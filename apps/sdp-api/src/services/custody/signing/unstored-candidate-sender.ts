import { createHash, randomUUID } from "node:crypto";
import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import { createHttpSender } from "@sdp/custody/http-sender";
import type { Sender } from "@sdp/custody/provider";
import { importPKCS8, SignJWT } from "jose";

/**
 * A credential a customer has entered but SDP has not stored yet, so it has no reference Safe
 * Proxy could read it under.
 */
export type UnstoredCandidate =
  | { provider: "privy"; appId: string; appSecret: string }
  | { provider: "fireblocks"; apiKey: string; apiSecretPem: string };

/**
 * TEMPORARY: the only path that reaches a provider from this process, for the two reads that run
 * before a credential is stored (the Privy submission check and Fireblocks vault discovery during
 * registration). It goes once those reads run against a stored credential through Safe Proxy.
 * Never used for anything that moves funds.
 */
export async function createUnstoredCandidateSender(candidate: UnstoredCandidate): Promise<Sender> {
  switch (candidate.provider) {
    case "privy": {
      const headers = {
        Authorization: `Basic ${Buffer.from(`${candidate.appId}:${candidate.appSecret}`).toString("base64")}`,
        "privy-app-id": candidate.appId,
      };
      return createHttpSender({
        origin: () => custodyClusterConfig().privy.origin,
        headers: async () => headers,
        idempotencyKeyHeader: "privy-idempotency-key",
        refusal: async () => null,
      });
    }
    case "fireblocks": {
      const privateKey = await importPKCS8(candidate.apiSecretPem, "RS256");
      const { apiKey } = candidate;
      return createHttpSender({
        origin: () => custodyClusterConfig().fireblocks.origin,
        headers: async ({ path, body }) => {
          const now = Math.floor(Date.now() / 1000);
          const token = await new SignJWT({
            bodyHash: createHash("sha256").update(body).digest("hex"),
            nonce: randomUUID(),
            uri: path,
          })
            .setProtectedHeader({ alg: "RS256" })
            .setSubject(apiKey)
            .setIssuedAt(now)
            .setExpirationTime(now + 30)
            .sign(privateKey);
          return { Authorization: `Bearer ${token}`, "X-API-Key": apiKey };
        },
        idempotencyKeyHeader: "Idempotency-Key",
        refusal: async () => null,
      });
    }
    default: {
      const unhandled: never = candidate;
      throw new Error(`Unhandled unstored candidate: ${JSON.stringify(unhandled)}`);
    }
  }
}
