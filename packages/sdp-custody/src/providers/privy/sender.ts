import { custodyClusterConfig } from "#/cluster-config";
import { createHttpSender } from "#/http-sender";
import type { Sender } from "#/provider";
import { PROVIDER_WIRE } from "#/provider-wire";

export interface PrivyCredential {
  appId: string;
  appSecret: string;
}

/** Sends Privy requests from this process, authenticated with the app's ID and secret. */
export function createPrivySender({ appId, appSecret }: PrivyCredential): Sender {
  const headers = {
    Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString("base64")}`,
    "privy-app-id": appId,
  };
  return createHttpSender({
    origin: () => custodyClusterConfig().privy.origin,
    headers: async () => headers,
    idempotencyKeyHeader: PROVIDER_WIRE.privy.idempotencyKeyHeader,
    refusal: async () => null,
  });
}
