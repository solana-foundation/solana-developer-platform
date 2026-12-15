import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { createLocalFileStore, prepareLocalFileStore } from "./credentials/local-file";
import { localCaller } from "./middleware";
import { startSafeProxy } from "./runtime";
import { positiveInteger, readEnv } from "./utils";

// The local entry (`pnpm dev`). Customer credentials live in a plaintext file under this
// worktree's ignored .secrets folder, so it never runs anywhere deployed.

if (process.env.K_SERVICE !== undefined) {
  throw new Error("invalid settings: K_SERVICE (the local entry does not run on Cloud Run)");
}

const SDP_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const sdpRootPackage = z
  .object({ name: z.literal("solana-developer-platform") })
  .safeParse(JSON.parse(readFileSync(join(SDP_ROOT, "package.json"), "utf8")));
if (!sdpRootPackage.success) {
  throw new Error(`invalid layout: ${SDP_ROOT} is not the SDP repository root`);
}
const CREDENTIALS_FILE = join(SDP_ROOT, ".secrets", "safe-proxy", "credentials.json");

await startSafeProxy(async () => {
  const { SDP_SAFE_PROXY_PORT: port } = readEnv({ SDP_SAFE_PROXY_PORT: positiveInteger });
  const listensOn = { hostname: "127.0.0.1", port };
  await prepareLocalFileStore(CREDENTIALS_FILE);
  return {
    loadCallerKeys: null,
    allowedClusters: SOLANA_CLUSTERS,
    caller: localCaller(listensOn),
    listensOn,
    build: { revision: "local", commit: "local" },
    credentialStore: createLocalFileStore({
      path: CREDENTIALS_FILE,
      location: { projectId: "sdp-local", secretPrefix: "sdp-provider-credentials" },
    }),
  };
});
