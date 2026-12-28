import { isDeepStrictEqual, parseArgs } from "node:util";
import { supportsVaultOwnerBatchRead } from "@sdp/earn/capabilities";
import type { EarnVaultOwnerBatchCoverage, EarnVaultPositionSnapshot } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { setRpcTelemetrySink } from "@sdp/rpc/telemetry";
import { parseDecimalAmount } from "@sdp/solana/amount";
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
const holderLimit = Number(args.holders);
if (!Number.isSafeInteger(holderLimit) || holderLimit < 1) {
  throw new Error("--holders is a whole number above zero");
}
const VALUE_DRIFT_LIMIT = 0.005;
const env: Env = { ENVIRONMENT: "development", API_VERSION: "v1" };
if (process.env.JUPITER_SWAP_API_KEY) {
  env.JUPITER_SWAP_API_KEY = process.env.JUPITER_SWAP_API_KEY;
}

type Phase = "discover" | "single" | "batched" | "explain";
let phase: Phase = "discover";
const requests: Record<Phase, Map<string, number>> = {
  discover: new Map(),
  single: new Map(),
  batched: new Map(),
  explain: new Map(),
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

async function largestHolders(shareMint: string): Promise<string[]> {
  const rpc = createClusterRpc();
  const { value: largest } = await rpc.getTokenLargestAccounts(address(shareMint)).send();
  const accounts = largest.slice(0, holderLimit).map((account) => account.address);
  const { value } = await rpc.getMultipleAccounts(accounts, { encoding: "base64" }).send();
  const owners = value.flatMap((account) =>
    account ? [getTokenDecoder().decode(getBase64Encoder().encode(account.data[0])).owner] : []
  );
  return [...new Set<string>(owners)];
}

async function sharesOutsideAssociatedAccount(
  owner: string,
  shareMint: string
): Promise<{ baseUnits: bigint; decimals: number } | undefined> {
  const mint = address(shareMint);
  const { value } = await createClusterRpc()
    .getTokenAccountsByOwner(address(owner), { mint }, { encoding: "jsonParsed" })
    .send();
  const [first] = value;
  if (!first) return undefined;
  let baseUnits = 0n;
  for (const { pubkey, account } of value) {
    const [associated] = await findAssociatedTokenPda({
      owner: address(owner),
      mint,
      tokenProgram: account.owner,
    });
    if (pubkey !== associated) baseUnits += BigInt(account.data.parsed.info.tokenAmount.amount);
  }
  return { baseUnits, decimals: first.account.data.parsed.info.tokenAmount.decimals };
}

async function differsOnlyByOutsideShares(
  single: EarnVaultPositionSnapshot,
  batched: EarnVaultPositionSnapshot
): Promise<boolean> {
  const identity = ({
    shares,
    withdrawableShares,
    tokenValue,
    ...rest
  }: EarnVaultPositionSnapshot) => rest;
  if (!isDeepStrictEqual(identity(single), identity(batched))) return false;
  const outside = await sharesOutsideAssociatedAccount(single.owner, single.shareMint);
  if (!outside || outside.baseUnits === 0n) return false;
  const missing = (whole: string, counted: string) =>
    parseDecimalAmount(whole, outside.decimals) - parseDecimalAmount(counted, outside.decimals);
  return (
    missing(single.shares, batched.shares) === outside.baseUnits &&
    missing(single.withdrawableShares, batched.withdrawableShares) === outside.baseUnits
  );
}

async function compare(
  single: PromiseSettledResult<EarnVaultPositionSnapshot | undefined> | undefined,
  snapshot: EarnVaultPositionSnapshot | undefined,
  coverage: EarnVaultOwnerBatchCoverage
): Promise<string> {
  if (single?.status !== "fulfilled" || single.value === undefined) {
    return snapshot ? "SINGLE-UNREADABLE" : "UNREADABLE";
  }
  if (!snapshot) return "BATCH-FAILED";
  const { tokenValue: singleValue, ...singleFields } = single.value;
  const { tokenValue: batchedValue, ...batchedFields } = snapshot;
  if ((singleValue === undefined) !== (batchedValue === undefined)) return "VALUE-MISSING";
  if (isDeepStrictEqual(singleFields, batchedFields)) {
    const drift = Math.abs(Number(singleValue ?? 0) - Number(batchedValue ?? 0));
    return drift <= Number(singleValue ?? 0) * VALUE_DRIFT_LIMIT ? "match" : "VALUE-MISMATCH";
  }
  return coverage === "associated_account_only" &&
    (await differsOnlyByOutsideShares(single.value, snapshot))
    ? "outside-associated-account"
    : "MISMATCH";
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
  let holders: string[];
  if (args.owners) {
    holders = args.owners.split(",").map((owner) => owner.trim());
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
  const singles = await mapSettledWithConcurrency(holders, 4, async (owner) => {
    const [position] = await client(provider).readVaultPositions(earnRuntime(env), {
      providerReferences: [providerReference],
      owner,
    });
    return position;
  });
  if (holders.length === 0) {
    process.stdout.write(`${label} has no holders to compare\n`);
    process.exitCode = 1;
    return;
  }
  const singleMs = Math.round(performance.now() - singleStarted);

  phase = "batched";
  const batchedStarted = performance.now();
  const batchedClient = client(provider);
  if (!supportsVaultOwnerBatchRead(batchedClient)) throw new Error("Missing multi-owner read");
  const batched = await batchedClient.readVaultPositionsForOwners(earnRuntime(env), {
    holdings: holders.map((owner) => ({ owner, providerReference })),
  });
  const batchedMs = Math.round(performance.now() - batchedStarted);
  const batchedByOwner = new Map<string, EarnVaultPositionSnapshot>(
    batched.snapshots.map((snapshot) => [snapshot.owner, snapshot])
  );

  phase = "explain";
  const tally = new Map<string, number>();
  for (const [index, owner] of holders.entries()) {
    const single = singles[index];
    const snapshot = batchedByOwner.get(owner);
    const verdict = await compare(single, snapshot, batchedClient.ownerBatchCoverage);
    tally.set(verdict, (tally.get(verdict) ?? 0) + 1);
    if (verdict === verdict.toUpperCase()) process.exitCode = 1;
    const own = single?.status === "fulfilled" ? single.value : undefined;
    process.stdout.write(
      `${label} ${owner} ${verdict} shares=${own?.shares ?? "none"}/${snapshot?.shares ?? "none"} ` +
        `value=${own?.tokenValue ?? "none"}/${snapshot?.tokenValue ?? "none"}\n`
    );
  }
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
