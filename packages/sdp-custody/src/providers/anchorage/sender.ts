import { createPrivateKey, sign } from "node:crypto";
import { custodyClusterConfig } from "#/cluster-config";
import { createHttpSender } from "#/http-sender";
import type { Sender } from "#/provider";

export interface AnchorageCredential {
  apiKey: string;
  /** The 32-byte Ed25519 seed registered with the Anchorage API access key. */
  signingKeyHex: string;
}

/** Import once; sign the exact method, path (including query) and body sent on every call. */
export function createAnchorageSender({ apiKey, signingKeyHex }: AnchorageCredential): Sender {
  if (!/^[a-fA-F0-9]{64}$/.test(signingKeyHex) || apiKey.trim().length === 0)
    throw new Error("Invalid Anchorage API credential");
  const key = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(signingKeyHex, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  });
  const send = createHttpSender({
    origin: () => custodyClusterConfig().anchorage.origin,
    headers: async ({ method, path, body }) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      return {
        "Api-Access-Key": apiKey,
        "Api-Timestamp": timestamp,
        "Api-Signature": sign(
          null,
          Buffer.from(`${timestamp}${method}${path}${body}`),
          key
        ).toString("hex"),
      };
    },
    // Anchorage uses body.idempotentId, never an invented idempotency header.
    idempotencyKeyHeader: null,
  });
  return (request, signal) => {
    if (
      !request.path.startsWith("/v2/") ||
      request.path.includes("#") ||
      request.idempotencyKey !== undefined
    )
      throw new Error("Invalid Anchorage request");
    return send(request, signal);
  };
}
