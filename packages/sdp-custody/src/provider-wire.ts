import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { ProviderRequest } from "#/provider";
import { fireblocksIdempotencyKey } from "#/providers/fireblocks/http";

/** How a provider's requests look on the wire, apart from auth and host. */
export interface ProviderWire {
  /** Where the provider's API starts: the paths handlers build begin after it. */
  basePath: string;
  idempotencyKeyHeader: string;
  /** The request as the provider is sent it. */
  prepare(request: ProviderRequest): Promise<ProviderRequest>;
}

export const PROVIDER_WIRE = {
  fireblocks: {
    basePath: "",
    idempotencyKeyHeader: "Idempotency-Key",
    prepare: async (request) =>
      request.idempotencyKey === undefined
        ? request
        : { ...request, idempotencyKey: await fireblocksIdempotencyKey(request.idempotencyKey) },
  },
  privy: {
    basePath: "/v1",
    idempotencyKeyHeader: "privy-idempotency-key",
    prepare: async (request) => request,
  },
} as const satisfies Record<SafeProxyProvider, ProviderWire>;
