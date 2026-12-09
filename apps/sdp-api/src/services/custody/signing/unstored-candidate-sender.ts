import { createHash, randomUUID } from "node:crypto";
import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import { createHttpSender } from "@sdp/custody/http-sender";
import type { Sender } from "@sdp/custody/provider";
import { importPKCS8, SignJWT } from "jose";

/**
 * A credential a customer has entered but SDP has not stored yet, so it has no reference Safe
 * Proxy could read it under.
 */
export type UnstoredCandidate = { provider: "fireblocks"; apiKey: string; apiSecretPem: string };

/**
 * TEMPORARY: the only path that reaches a provider from this process, for the read that runs
 * before a credential is stored (Fireblocks vault discovery during registration). It goes once
 * that read runs against a stored credential through Safe Proxy.
 * Never used for anything that moves funds.
 */
export async function createUnstoredCandidateSender(candidate: UnstoredCandidate): Promise<Sender> {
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
