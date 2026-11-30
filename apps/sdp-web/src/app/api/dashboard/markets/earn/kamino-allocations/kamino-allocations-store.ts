import { earnCachedVaultCompositionSchema } from "@sdp/types/earn-composition";
import { z } from "zod";
import { BASE58_ADDRESS_PATTERN } from "@/app/(session)/dashboard/[projectId]/markets/base58-address";
import type { KaminoVaultAllocationsBatch } from "@/app/(session)/dashboard/[projectId]/markets/treasury-solutions/kamino-allocations-schema";
import { createSdpApiClient } from "@/lib/sdp-api";

const strategiesPageSchema = z.object({
  strategies: z.array(
    z.object({
      provider: z.string(),
      providerReference: z.string(),
      hostCluster: z.string(),
      composition: earnCachedVaultCompositionSchema.optional(),
    })
  ),
  total: z.number().int().nonnegative(),
});

/** Reads only SDP's database-backed discovery response, under this request's project.
 * No upstream calls or process-wide auth/allowlist caches. Missing snapshots stay absent.
 */
export async function readVaultsAllocations(
  vaults: readonly string[]
): Promise<KaminoVaultAllocationsBatch> {
  const requested = new Set(vaults.filter((vault) => BASE58_ADDRESS_PATTERN.test(vault)));
  if (requested.size === 0) return { vaults: {} };
  const client = await createSdpApiClient();
  const read: KaminoVaultAllocationsBatch["vaults"] = {};
  let listed = 0;
  for (let page = 1; page <= 20; page += 1) {
    const response = strategiesPageSchema.parse(
      await client.fetch<unknown>(
        `/v1/earn/discovery?cluster=mainnet-beta&page=${page}&pageSize=100`
      )
    );
    for (const strategy of response.strategies) {
      listed += 1;
      if (
        strategy.provider === "kamino" &&
        strategy.hostCluster === "mainnet-beta" &&
        requested.has(strategy.providerReference) &&
        strategy.composition !== undefined
      ) {
        read[strategy.providerReference] = strategy.composition;
      }
    }
    if (listed >= response.total) return { vaults: read };
    if (response.strategies.length < 100)
      throw new Error("Earn strategies pagination ended before the reported total");
  }
  throw new Error("Earn strategies pagination exceeded its safety limit");
}
