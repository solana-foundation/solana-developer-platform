import { type EarnVaultComposition, earnVaultCompositionSchema } from "@sdp/types/earn-composition";
import { z } from "zod";
import { providerUnavailable } from "#/errors";
import { providerFetchJson } from "#/fetch";

const vaultAddressSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

/** One public HTTP read, zero Solana RPC calls. The worker owns caching. */
export async function readKaminoComposition(
  providerReference: string
): Promise<EarnVaultComposition> {
  const vault = vaultAddressSchema.parse(providerReference);
  const payload = await providerFetchJson(
    "kamino",
    `https://api.kamino.finance/kvaults/vaults/${vault}/allocations`,
    {
      method: "GET",
      timeoutMs: 10_000,
    }
  );
  const parsed = earnVaultCompositionSchema.safeParse(payload);
  if (!parsed.success) throw providerUnavailable("Kamino returned invalid vault composition");
  // A provider response with a future marker cannot establish snapshot freshness.
  if (Date.parse(parsed.data.asOf) > Date.now() + 60_000) {
    throw providerUnavailable("Kamino returned a future composition timestamp");
  }
  return parsed.data;
}
