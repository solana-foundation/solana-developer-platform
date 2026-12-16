import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import {
  FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
  FIREBLOCKS_SUPPORTED_ASSETS_PATH,
  fireblocksSupportedAssetsSchema,
  fireblocksTransferAssets,
} from "@sdp/types/fireblocks";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/addresses";
import { assetCatalogueUnavailable, badGateway, forbidden } from "@/errors";
import { authHeaders, type ProviderCredential } from "@/provider-auth";
import { FIREBLOCKS_NATIVE_ASSET } from "./routes";

const CATALOGUE_TTL_MS = 300_000;
const MAX_CATALOGUES = 32;
const MAX_CACHED_IDS_PER_CATALOGUE = 4096;
const LOOKUP_TIMEOUT_MS = 3_000;

interface Workspace {
  host: string;
  cluster: SolanaCluster;
  versionRef: string | null;
}

function cacheKey({ cluster, versionRef }: Workspace): string {
  return `${cluster}:${versionRef ?? "managed"}`;
}

async function catalogueBytes(response: Response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw assetCatalogueUnavailable();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > FIREBLOCKS_LIST_MAX_RESPONSE_BYTES) throw assetCatalogueUnavailable();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function transferIds(bytes: Buffer, cluster: SolanaCluster): ReadonlySet<string> {
  const assets = fireblocksSupportedAssetsSchema.parse(JSON.parse(bytes.toString("utf8")));
  const { nativeAsset } = CUSTODY_CLUSTER_CONFIG[cluster].fireblocks;
  const ids = new Set<string>();
  for (const [mint, { assetId }] of fireblocksTransferAssets(assets, nativeAsset)) {
    if (isAddress(mint)) ids.add(assetId);
  }
  return ids;
}

type Fireblocks = Extract<ProviderCredential, { provider: "fireblocks" }>;

/** Only derived identifiers survive a read. Every transfer still loads its credential. */
export class FireblocksAssets {
  private readonly cached = new Map<string, { ids: ReadonlySet<string>; expiresAtMs: number }>();
  private readonly pending = new Map<string, Promise<ReadonlySet<string>>>();

  private remember(key: string, ids: ReadonlySet<string>) {
    this.cached.delete(key);
    if (ids.size > MAX_CACHED_IDS_PER_CATALOGUE) return;
    if (this.cached.size >= MAX_CATALOGUES) {
      const oldest = this.cached.keys().next();
      if (!oldest.done) this.cached.delete(oldest.value);
    }
    this.cached.set(key, { ids, expiresAtMs: Date.now() + CATALOGUE_TTL_MS });
  }

  /** Payment preparation already reads the catalogue. Relay its original bytes. */
  async observe(workspace: Workspace, response: Response) {
    const key = cacheKey(workspace);
    try {
      const bytes = await catalogueBytes(response);
      // A fresh preparation read supersedes any earlier cold lookup still in flight.
      this.pending.delete(key);
      this.remember(key, transferIds(bytes, workspace.cluster));
      return bytes;
    } catch {
      this.cached.delete(key);
      throw badGateway();
    }
  }

  private async lookup(workspace: Workspace, credential: Fireblocks, timeoutMs: number) {
    const path = FIREBLOCKS_SUPPORTED_ASSETS_PATH;
    try {
      const response = await fetch(`https://${workspace.host}${path}`, {
        method: "GET",
        headers: await authHeaders(credential, path, ""),
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(timeoutMs, LOOKUP_TIMEOUT_MS)),
      });
      return transferIds(await catalogueBytes(response), workspace.cluster);
    } catch {
      throw assetCatalogueUnavailable();
    }
  }

  private catalogue(workspace: Workspace, credential: Fireblocks, timeoutMs: number) {
    const key = cacheKey(workspace);
    const cached = this.cached.get(key);
    if (cached && cached.expiresAtMs > Date.now()) return cached.ids;
    const pending = this.pending.get(key);
    if (pending) return pending;

    const read = this.lookup(workspace, credential, timeoutMs)
      .then((ids) => {
        if (this.pending.get(key) !== read) {
          const newer = this.cached.get(key);
          if (!newer) throw assetCatalogueUnavailable();
          return newer.ids;
        }
        this.remember(key, ids);
        return ids;
      })
      .finally(() => {
        if (this.pending.get(key) === read) this.pending.delete(key);
      });
    this.pending.set(key, read);
    return read;
  }

  async requireTransferAsset(
    workspace: Workspace,
    credential: Fireblocks,
    assetId: string,
    timeoutMs: number
  ) {
    if (assetId === CUSTODY_CLUSTER_CONFIG[workspace.cluster].fireblocks.nativeAsset) return;
    if (FIREBLOCKS_NATIVE_ASSET.safeParse(assetId).success) throw forbidden("body_not_allowed");
    const ids = await this.catalogue(workspace, credential, timeoutMs);
    if (!ids.has(assetId)) throw forbidden("body_not_allowed");
  }
}
