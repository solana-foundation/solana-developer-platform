import { setTimeout as delay } from "node:timers/promises";
import { earnSwapSourceTokens } from "@sdp/types/earn";
import { earnShelfEntries } from "@sdp/types/earn-shelf";
import { assertNever } from "@sdp/types/payments";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { checkDepositSwapRoutes, EARN_SWAP_PROBE_OWNER } from "@/services/earn/deposit-swap-routes";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import type { Env } from "@/types/env";

function routeLabel(fits: boolean | undefined) {
  switch (fits) {
    case true:
      return "fits";
    case false:
      return "no route";
    case undefined:
      return "unavailable";
    default:
      return assertNever(fits);
  }
}

// Read the shelf and the same eligibility check as the dashboard. No signing,
// persistence, fee reservation, simulation or submission.
const env: Env = {
  ENVIRONMENT: "development",
  API_VERSION: "v1",
  JUPITER_SWAP_API_KEY: process.env.JUPITER_SWAP_API_KEY,
  // Model the extra signer only on providers that support it. No Kora call.
  ...(process.argv.includes("--sponsored") && {
    KORA_MAINNET_URL: "https://sizing.invalid",
    EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
    EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true",
    EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: "true",
    EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: "true",
  }),
};
if (!env.JUPITER_SWAP_API_KEY?.trim()) throw new Error("Missing JUPITER_SWAP_API_KEY");
// Model a custody wallet whose provider signs v1, as the dashboard does for one: a route too large
// for v0 still fits when it fits v1.
const allowedVersion = process.argv.includes("--v1") ? 1 : 0;

await runInEnvironmentClusterScope("production", async () => {
  const sources = earnSwapSourceTokens("mainnet-beta");
  for (const { provider, providerReference } of earnShelfEntries("mainnet-beta")) {
    const deadline = createVaultDeadline();
    const client = resolveVaultDirectClient(env, provider, deadline);
    if (!client) throw new Error(`Missing deposit client for ${provider}`);
    const [position] = await client.readVaultPositions(earnRuntime(env), {
      providerReferences: [providerReference],
      owner: EARN_SWAP_PROBE_OWNER,
    });
    if (position?.providerReference !== providerReference)
      throw new Error("Missing vault identity");
    const depositMint = position.tokenMint;
    const token = WELL_KNOWN_TOKEN_BY_MINT.get(depositMint)?.symbol ?? depositMint;
    const { swapMints, unavailable } = await checkDepositSwapRoutes(env, {
      client,
      execution: { mode: "sync" },
      providerReference,
      depositMint,
      requested: sources.map(({ mint }) => mint),
      deadline,
      allowedVersion,
    });
    const routable = new Set(swapMints);
    const unchecked = new Set(unavailable);
    for (const { mint, symbol } of sources) {
      if (mint === depositMint) continue;
      const result = routeLabel(unchecked.has(mint) ? undefined : routable.has(mint));
      process.stdout.write(`${provider} ${providerReference} ${symbol}/${token} ${result}\n`);
    }
    if (unchecked.size) process.exitCode = 1;
    await delay(1100);
  }
});
