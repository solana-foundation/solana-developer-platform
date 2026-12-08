import { fileURLToPath } from "node:url";
import { createLocalFileStore, prepareLocalFileStore } from "./credentials/local-file";
import { localCaller } from "./middleware";
import { startSafeProxy } from "./runtime";
import { positiveInteger, readEnv } from "./utils";

// The local entry (`pnpm dev`). Customer credentials live in a plaintext file under this
// worktree's ignored .secrets folder, so it never runs anywhere deployed.

const CREDENTIALS_FILE = fileURLToPath(
  new URL("../../../.secrets/safe-proxy/credentials.json", import.meta.url)
);

if (process.env.K_SERVICE !== undefined) {
  throw new Error("invalid settings: K_SERVICE (the local entry does not run on Cloud Run)");
}

await startSafeProxy(async () => {
  const { SDP_SAFE_PROXY_PORT: port } = readEnv({ SDP_SAFE_PROXY_PORT: positiveInteger });
  const listensOn = { hostname: "127.0.0.1", port };
  await prepareLocalFileStore(CREDENTIALS_FILE);
  return {
    caller: localCaller(listensOn),
    listensOn,
    build: { revision: "local", commit: "local" },
    credentialStore: createLocalFileStore({
      path: CREDENTIALS_FILE,
      location: { projectId: "sdp-local", secretPrefix: "sdp-provider-credentials" },
    }),
  };
});
