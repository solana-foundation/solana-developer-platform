import { type Integrations, integrationsSchema } from "@sdp/types/integrations";
import type { SdpApiClient } from "@/lib/sdp-api";

/**
 * Reads which providers the request's project can use, and how, from
 * `GET /v1/integrations`.
 *
 * @param client - The client scoped to the request's project.
 * @param signal - Aborts the read, for a caller that must not wait on it.
 * @returns The project's environment and every provider the deployment's
 *   public API publishes, with its availability for the project, each custody
 *   provider's setup, and the managed RPC pool.
 */
export async function fetchProjectProviderAvailability(
  client: SdpApiClient,
  signal?: AbortSignal
): Promise<Integrations> {
  const response = signal
    ? await client.fetch<unknown>("/v1/integrations", { signal })
    : await client.fetch<unknown>("/v1/integrations");
  return integrationsSchema.parse(response);
}
