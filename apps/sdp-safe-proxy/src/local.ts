import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { importPKCS8 } from "jose";
import { z } from "zod";
import { createLocalFileStore, prepareLocalFileStore } from "./credentials/local-file";
import { platformCredentials } from "./credentials/platform";
import { localCaller } from "./middleware";
import type { PlatformCredential } from "./provider-auth";
import { startSafeProxy } from "./runtime";
import { inReleaseChannel, positiveInteger, readEnv } from "./utils";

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

async function fireblocksFromEnv(): Promise<PlatformCredential> {
  const fireblocks = readEnv({
    FIREBLOCKS_API_KEY: z.string().min(1),
    FIREBLOCKS_API_SECRET: z
      .string()
      .min(1)
      .transform((key) => key.replace(/\\n/g, "\n").trim()),
  });
  return {
    credential: {
      provider: "fireblocks",
      fireblocks: {
        apiKey: fireblocks.FIREBLOCKS_API_KEY,
        privateKey: await importPKCS8(fireblocks.FIREBLOCKS_API_SECRET, "RS256"),
      },
    },
    key: null,
  };
}

function privyFromEnv(): PlatformCredential {
  const privy = readEnv({ PRIVY_APP_ID: z.string().min(1), PRIVY_APP_SECRET: z.string().min(1) });
  return {
    credential: {
      provider: "privy",
      privy: { appId: privy.PRIVY_APP_ID, appSecret: privy.PRIVY_APP_SECRET },
    },
    key: null,
  };
}

async function platformFromEnv(): Promise<PlatformCredential[]> {
  return [
    ...(inReleaseChannel("fireblocks", "managed") ? [await fireblocksFromEnv()] : []),
    ...(inReleaseChannel("privy", "managed") ? [privyFromEnv()] : []),
  ];
}

await startSafeProxy(async () => {
  const { SDP_SAFE_PROXY_PORT: port } = readEnv({ SDP_SAFE_PROXY_PORT: positiveInteger });
  const listensOn = { hostname: "127.0.0.1", port };
  await prepareLocalFileStore(CREDENTIALS_FILE);
  const platform = platformCredentials(await platformFromEnv());
  return {
    loadCallerKeys: null,
    loadPlatformCredentials: async () => platform,
    caller: localCaller(listensOn),
    listensOn,
    build: { revision: "local", commit: "local" },
    credentialStore: createLocalFileStore({
      path: CREDENTIALS_FILE,
      location: { projectId: "sdp-local", secretPrefix: "sdp-provider-credentials" },
    }),
  };
});
