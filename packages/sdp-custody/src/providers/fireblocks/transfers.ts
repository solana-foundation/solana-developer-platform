import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";
import { type FireblocksSupportedAsset, fireblocksSupportedAssetsSchema } from "./api";
import { fireblocksRequest } from "./http";

export interface FireblocksTransferAccess {
  apiKey: string;
  apiSecretPem: string;
}

const catalogues = new Map<
  string,
  { expires: number; value: Promise<FireblocksSupportedAsset[]> }
>();

function invalid(): never {
  throw new SigningError("Invalid Fireblocks transfer response", "NETWORK_ERROR");
}
/** Static catalogue only: share concurrent reads, cache successes for five minutes. */
export async function resolveFireblocksTransferAsset(
  runtime: CustodyProvisioningRuntime,
  access: FireblocksTransferAccess,
  nativeAsset: "SOL" | "SOL_TEST",
  mint: string | null
): Promise<{ id: string; decimals: number }> {
  if (mint === null) return { id: nativeAsset, decimals: 9 };
  const cacheKey = access.apiKey;
  let entry = catalogues.get(cacheKey);
  if (!entry || entry.expires <= runtime.now()) {
    if (catalogues.size >= 100) {
      // SAFETY: the size check guarantees a first entry; this synchronous read cannot interleave with another eviction.
      catalogues.delete(catalogues.keys().next().value as string);
    }
    const value = fireblocksRequest<unknown>(runtime, {
      ...access,
      method: "GET",
      uri: "/v1/supported_assets",
    }).then((assets) => {
      const parsed = fireblocksSupportedAssetsSchema.safeParse(assets);
      return parsed.success ? parsed.data : invalid();
    });
    entry = { expires: runtime.now() + 300_000, value };
    catalogues.set(cacheKey, entry);
    const current = entry;
    value.catch(() => {
      if (catalogues.get(cacheKey) === current) catalogues.delete(cacheKey);
    });
  }
  const matches = (await entry.value).filter(
    (asset) =>
      asset?.type === "SOL_ASSET" &&
      asset.nativeAsset === nativeAsset &&
      asset.issuerAddress === mint
  );
  if (
    matches.length !== 1 ||
    typeof matches[0]?.id !== "string" ||
    typeof matches[0].decimals !== "number" ||
    !Number.isInteger(matches[0].decimals) ||
    matches[0].decimals < 0 ||
    matches[0].decimals > 18
  ) {
    throw new SigningError(
      "The token mint is not uniquely supported by Fireblocks on this Solana network",
      "INVALID_REQUEST"
    );
  }
  return { id: matches[0].id, decimals: matches[0].decimals };
}
