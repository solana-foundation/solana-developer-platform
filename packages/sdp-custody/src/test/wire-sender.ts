import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { createHttpSender } from "#/http-sender";
import type { Sender } from "#/provider";
import { PROVIDER_WIRE } from "#/provider-wire";

/** Where a test's provider requests go; `stubProviderFetch` answers them. */
export const TEST_PROVIDER_ORIGIN = "https://provider.test";

/**
 * Sends `provider`'s requests over `fetch` in the form Safe Proxy is sent them, to
 * {@link TEST_PROVIDER_ORIGIN}. Every answer is taken as the provider's own.
 */
export function wireSender(provider: SafeProxyProvider): Sender {
  const wire = PROVIDER_WIRE[provider];
  const send = createHttpSender({
    origin: () => `${TEST_PROVIDER_ORIGIN}${wire.basePath}`,
    headers: async () => ({}),
    idempotencyKeyHeader: wire.idempotencyKeyHeader,
    refusal: async () => null,
  });
  return async (request, signal) => send(await wire.prepare(request), signal);
}
