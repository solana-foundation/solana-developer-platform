import { isDeepStrictEqual, parseArgs } from "node:util";
import { supportsVaultOwnerBatchRead } from "@sdp/earn/capabilities";
import type { EarnVaultPositionSnapshot } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { setRpcTelemetrySink } from "@sdp/rpc/telemetry";
import { earnShelfEntries } from "@sdp/types/earn-shelf";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { address, getBase64Encoder } from "@solana/kit";
import { findAssociatedTokenPda, getTokenDecoder } from "@solana-program/token";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { EARN_SWAP_PROBE_OWNER } from "@/services/earn/deposit-swap-routes";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import type { Env } from "@/types/env";

// Read-only: compares each owner's own position read with the multi-owner read of the same
// holdings, and counts the RPC requests each sends. No signing, persistence or submission.
const { values: args } = parseArgs({
  options: {
    cluster: { type: "string", default: "mainnet-beta" },
    provider: { type: "string" },
    reference: { type: "string" },
    owners: { type: "string" },
    holders: { type: "string", default: "20" },
  },
});
if (args.cluster !== "mainnet-beta" && args.cluster !== "devnet") {
  throw new Error("--cluster is mainnet-beta or devnet");
}
if (args.reference && !args.provider) throw new Error("--reference needs --provider");
const cluster: SolanaCluster = args.cluster;
const holderLimit = Number.parseInt(args.holders, 10);
const jupiterSwapApiKey = process.env.JUPITER_SWAP_API_KEY;
const env: Env = {
  ENVIRONMENT: "development",
  API_VERSION: "v1",
  ...(jupiterSwapApiKey ? { JUPITER_SWAP_API_KEY: jupiterSwapApiKey } : {}),
};

interface Holder {
  owner: string;
  heldInAssociatedAccount: boolean;
}

type Phase = "discover" | "single" | "batched";
let phase: Phase = "discover";
const requests: Record<Phase, Map<string, number>> = {
  discover: new Map(),
  single: new Map(),
  batched: new Map(),
};
setRpcTelemetrySink((event) => {
  if (event.event !== "sdp_rpc_attempt") return;
  requests[phase].set(event.method, (requests[phase].get(event.method) ?? 0) + 1);
});

function requestSummary(of: Phase): string {
  const counts = [...requests[of]];
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  return `${total} requests (${counts.map(([method, count]) => `${method} ${count}`).join(", ")})`;
}

function client(provider: string) {
  const resolved = resolveVaultDirectClient(env, provider, createVaultDeadline());
  if (!resolved) throw new Error(`Missing position client for ${provider}`);
  return resolved;
}

async function largestHolders(shareMint: string): Promise<Holder[]> {
  const rpc = createClusterRpc();
  const mint = address(shareMint);
  const { value: largest } = await rpc.getTokenLargestAccounts(mint).send();
  const accounts = largest.slice(0, holderLimit).map((account) => account.address);
  const { value } = await rpc.getMultipleAccounts(accounts, { encoding: "base64" }).send();
  const holders = new Map<string, Holder>();
  await Promise.all(
    value.map(async (account, index) => {
      const tokenAccount = accounts[index];
      if (!account || !tokenAccount) return;
      const { owner } = getTokenDecoder().decode(getBase64Encoder().encode(account.data[0]));
      const [associated] = await findAssociatedTokenPda({
        owner,
        mint,
        tokenProgram: account.owner,
      });
      const known = holders.get(owner);
      holders.set(owner, {
        owner,
        heldInAssociatedAccount:
          associated === tokenAccount && (known?.heldInAssociatedAccount ?? true),
      });
    })
  );
  return [...holders.values()];
}

function valueDrift(single: string | undefined, batched: string | undefined): string {
  if (single === undefined || batched === undefined) {
    return single === batched ? "value=none" : `value=${single ?? "none"}/${batched ?? "none"}`;
  }
  const base = Number(single);
  const drift = base === 0 ? Number(batched) : Math.abs(Number(batched) - base) / base;
  return `value=${single}/${batched} drift=${drift.toExponential(2)}`;
}

async function verify(provider: string, providerReference: string): Promise<void> {
  const label = `${provider} ${providerReference}`;
  if (!supportsVaultOwnerBatchRead(client(provider))) {
    process.stdout.write(`${label} has no multi-owner read\n`);
    process.exitCode = 1;
    return;
  }
  for (const counts of Object.values(requests)) counts.clear();

  phase = "discover";
  let holders: Holder[];
  if (args.owners) {
    holders = args.owners
      .split(",")
      .map((owner) => ({ owner: owner.trim(), heldInAssociatedAccount: true }));
  } else {
    const [probe] = await client(provider).readVaultPositions(earnRuntime(env), {
      providerReferences: [providerReference],
      owner: EARN_SWAP_PROBE_OWNER,
    });
    if (probe?.providerReference !== providerReference) throw new Error("Missing vault identity");
    holders = await largestHolders(probe.shareMint);
  }

  phase = "single";
  const singleStarted = performance.now();
  const singles = await mapSettledWithConcurrency(holders, 4, async ({ owner }) => {
    const [position] = await client(provider).readVaultPositions(earnRuntime(env), {
      providerReferences: [providerReference],
      owner,
    });
    return position;
  });
  const singleMs = Math.round(performance.now() - singleStarted);

  phase = "batched";
  const batchedStarted = performance.now();
  const batchedClient = client(provider);
  if (!supportsVaultOwnerBatchRead(batchedClient)) throw new Error("Missing multi-owner read");
  const batched = await batchedClient.readVaultPositionsForOwners(earnRuntime(env), {
    holdings: holders.map(({ owner }) => ({ owner, providerReference })),
  });
  const batchedMs = Math.round(performance.now() - batchedStarted);
  const batchedByOwner = new Map<string, EarnVaultPositionSnapshot>(
    batched.snapshots.map((snapshot) => [snapshot.owner, snapshot])
  );

  const tally = new Map<string, number>();
  holders.forEach(({ owner, heldInAssociatedAccount }, index) => {
    const single = singles[index];
    const snapshot = batchedByOwner.get(owner);
    let verdict: string;
    if (single?.status !== "fulfilled" || single.value === undefined) {
      verdict = snapshot ? "single-unreadable" : "unreadable";
    } else if (!snapshot) {
      verdict = "BATCH-FAILED";
    } else {
      const { tokenValue: singleValue, ...singleFields } = single.value;
      const { tokenValue: batchedValue, ...batchedFields } = snapshot;
      if (isDeepStrictEqual(singleFields, batchedFields)) {
        verdict =
          (singleValue === undefined) === (batchedValue === undefined) ? "match" : "VALUE-MISSING";
      } else {
        verdict = heldInAssociatedAccount ? "MISMATCH" : "outside-associated-account";
      }
    }
    tally.set(verdict, (tally.get(verdict) ?? 0) + 1);
    if (verdict === verdict.toUpperCase()) process.exitCode = 1;
    const own = single?.status === "fulfilled" ? single.value : undefined;
    process.stdout.write(
      `${label} ${owner} ${verdict} shares=${own?.shares ?? "none"}/${snapshot?.shares ?? "none"} ` +
        `${valueDrift(own?.tokenValue, snapshot?.tokenValue)}\n`
    );
  });
  process.stdout.write(
    `${label} owners=${holders.length} ${[...tally].map(([verdict, count]) => `${verdict}=${count}`).join(" ")}\n` +
      `${label} per-owner: ${requestSummary("single")} in ${singleMs} ms\n` +
      `${label} multi-owner: ${requestSummary("batched")} in ${batchedMs} ms\n`
  );
}

await runInEnvironmentClusterScope(
  cluster === "mainnet-beta" ? "production" : "sandbox",
  async () => {
    const strategies =
      args.provider && args.reference
        ? [{ provider: args.provider, providerReference: args.reference }]
        : earnShelfEntries(cluster).filter(
            ({ provider }) => !args.provider || provider === args.provider
          );
    if (strategies.length === 0) {
      throw new Error(
        `No ${cluster} shelf strategy for ${args.provider ?? "any provider"}; name one with --reference`
      );
    }
    for (const { provider, providerReference } of strategies) {
      await verify(provider, providerReference);
    }
  }
);
