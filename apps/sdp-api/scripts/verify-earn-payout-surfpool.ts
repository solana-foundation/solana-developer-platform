import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createClusterRpc } from "@sdp/rpc/factory";
import { confirmTransaction } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { withTransientRpcRetry } from "@sdp/rpc/transient";
import { formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { JUPITER_LEND_USDT } from "@sdp/types/jupiter-lend-programs";
import { GENESIS_HASH_BY_CLUSTER, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  partiallySignTransaction,
} from "@solana/kit";
import { findAssociatedTokenPda, getTokenDecoder } from "@solana-program/token-2022";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { z } from "zod";
import { closeDatabasePools, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { AppError } from "@/lib/errors";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { LIGHTHOUSE_PROGRAM_ADDRESS } from "@/services/earn/payout-balance-check";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import {
  buildWalletDepositTransaction,
  buildWalletWithdrawalTransaction,
} from "@/services/earn/vault-wallet.service";
import type { Env } from "@/types/env";
import { runPostgresMigrations } from "./lib/run-postgres-migrations.mjs";

/** The part of a `simulateTransaction` reply the proof reads; an error reply has no logs. */
const simulationReplySchema = z.object({
  result: z
    .object({ value: z.object({ logs: z.array(z.string()).nullish() }).nullish() })
    .nullish(),
});

/**
 * Prove a withdrawal paid out in another stablecoin against a Mainnet fork: the vault exit, the
 * Jupiter swap and Lighthouse's in-transaction balance check, all real programs.
 *
 * For each provider it deposits, then:
 * 1. builds a payout withdrawal, credits the owner's deposit-token account after the build
 *    (as a parallel transaction would), signs and lands it: the snapshot is taken when the
 *    transaction runs, so the credit can't fail it, and the memory account is closed after;
 * 2. builds one whose swap would spend more than the exit pays: the owner holds enough of the
 *    deposit token for Jupiter, so only Lighthouse can refuse it, and preparation must answer
 *    `short_payout` with Lighthouse's failure in the simulation logs.
 *
 * Needs Surfpool 1.11 or later: older runtimes can't load Mainnet's Jupiter program.
 * surfpool start --rpc-url https://api.mainnet.solana.com --no-deploy --no-tui --no-studio
 * EARN_SWAP_FORK_RPC_URL=http://127.0.0.1:8899 pnpm --filter @sdp/api verify:earn-payout:surfpool
 */

const MAINNET = "mainnet-beta";
const JUPITER_BUILD_URL = "https://api.jup.ag/swap/v2";
// biome-ignore lint/security/noSecrets: Public Jupiter program address.
const JUPITER_SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const DEPOSIT = "25";
/** What the owner already holds of the deposit token, beside the position. */
const HELD = "50";
/** Rounding the payout swap leaves for the exit, as preparation does. */
const PAYOUT_SWAP_ROUNDING_ATOMS = 10n;
const ORG = "org_earn_payout_fork";
const USER = "usr_earn_payout_fork";
const PROJECT = "prj_earn_payout_fork";

const { EARN_SWAP_FORK_RPC_URL: forkUrl } = z
  .object({
    EARN_SWAP_FORK_RPC_URL: z
      .url()
      .transform((value) => new URL(value))
      .refine(
        (url) =>
          url.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
          url.username === "" &&
          url.password === "",
        "Surfpool RPC must be an unauthenticated loopback HTTP URL"
      ),
  })
  .parse(process.env);

// The proof reads Mainnet programs through Surfpool and submits only there.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("SOLANA_RPC_") && key.endsWith("_MAINNET_API_KEY_URL")) {
    delete process.env[key];
  }
}
process.env.SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL = forkUrl.toString();

async function cheat(
  method: string,
  params: readonly (string | Record<string, string | number>)[]
): Promise<void> {
  const response = await fetch(forkUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const reply = z
    .union([
      z.object({ result: z.unknown() }),
      z.object({ error: z.object({ message: z.string() }) }),
    ])
    .parse(await response.json());
  if ("error" in reply) throw new Error(`${method}: ${reply.error.message}`);
}

async function tokenAccount(owner: Address, mint: string) {
  const rpc = createClusterRpc();
  const account = (await rpc.getAccountInfo(address(mint), { encoding: "base64" }).send()).value;
  if (!account) throw new Error(`The fork is missing mint ${mint}`);
  const [ata] = await findAssociatedTokenPda({
    owner,
    mint: address(mint),
    tokenProgram: account.owner,
  });
  return { mint, ata, tokenProgram: account.owner };
}

async function balanceOf(account: Address): Promise<bigint> {
  const { value } = await createClusterRpc()
    .getAccountInfo(account, { commitment: "confirmed", encoding: "base64" })
    .send();
  return value === null
    ? 0n
    : getTokenDecoder().decode(getBase64Encoder().encode(value.data[0])).amount;
}

async function exists(account: Address): Promise<boolean> {
  const { value } = await createClusterRpc()
    .getAccountInfo(account, { commitment: "confirmed", encoding: "base64" })
    .send();
  return value !== null;
}

/** The Lighthouse memory account a built transaction writes: `MemoryWrite`'s fourth account. */
function memoryAccountOf(unsigned: string): Address {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(unsigned));
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const write = message.instructions.find(
    (instruction) =>
      message.staticAccounts[instruction.programAddressIndex] === LIGHTHOUSE_PROGRAM_ADDRESS &&
      instruction.data?.[0] === 0
  );
  const index = write?.accountIndices?.[3];
  const memory = index === undefined ? undefined : message.staticAccounts[index];
  if (memory === undefined) throw new Error("The payout withdrawal has no Lighthouse MemoryWrite");
  return memory;
}

async function settle(unsigned: string, owner: CryptoKeyPair) {
  const bytes = getBase64Encoder().encode(unsigned);
  const transaction = getTransactionDecoder().decode(bytes);
  const signed = await partiallySignTransaction([owner], transaction);
  const wire = getBase64EncodedWireTransaction(signed);
  const rpc = createClusterRpc();
  const signature = await withTransientRpcRetry(
    () => rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true }).send(),
    [250]
  );
  const confirmation = await confirmTransaction(rpc, signature, {
    timeoutMs: 20_000,
    pollIntervalMs: 200,
  });
  const landed = await rpc
    .getTransaction(signature, {
      commitment: "confirmed",
      encoding: "json",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
  if (!landed?.meta?.logMessages) throw new Error(`Missing fork transaction logs for ${signature}`);
  return {
    signature,
    slot: confirmation.slot,
    bytes: bytes.length,
    err: confirmation.err,
    logs: landed.meta.logMessages,
  };
}

/** The logs of every simulation the build sends to the fork, newest last. */
const simulationLogs: string[][] = [];

const cases = [
  {
    provider: "kamino",
    // biome-ignore lint/security/noSecrets: Public Steakhouse USDC vault on the Earn shelf.
    reference: "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
    payoutSymbol: "USDT",
    // Kamino's withdraw takes no minimum.
    exitMinimum: false,
  },
  {
    provider: "jupiter_lend",
    reference: JUPITER_LEND_USDT.assetMint,
    payoutSymbol: "USDC",
    exitMinimum: true,
  },
] as const;

async function verifyPayout(env: Env, entry: (typeof cases)[number]) {
  if (entry.reference === undefined) throw new Error("Missing vault reference");
  const providerReference = entry.reference;
  const signer = await generateKeyPair();
  const owner = await getAddressFromPublicKey(signer.publicKey);
  const client = resolveVaultDirectClient(env, entry.provider, createVaultDeadline());
  if (!client) throw new Error(`No client for ${entry.provider}`);
  const runtime = earnRuntime(env);
  const [identity] = await client.readVaultPositions(runtime, {
    providerReferences: [providerReference],
    owner,
  });
  if (!identity) throw new Error("Missing vault asset identity");
  const { tokenMint, shareMint } = identity;
  const decimals = WELL_KNOWN_TOKENS_BY_MINT.get(tokenMint);
  if (decimals === undefined) throw new Error(`${tokenMint} is not a payout-swap deposit token`);
  const payoutMint = WELL_KNOWN_TOKENS[entry.payoutSymbol].mints[MAINNET].address;
  const [deposit, payout, share] = await Promise.all([
    tokenAccount(owner, tokenMint),
    tokenAccount(owner, payoutMint),
    tokenAccount(owner, shareMint),
  ]);
  const held = parseDecimalAmount(HELD, decimals);
  await cheat("surfnet_setAccount", [owner, { lamports: 1_000_000_000 }]);
  await cheat("surfnet_setTokenAccount", [
    owner,
    tokenMint,
    { amount: Number(parseDecimalAmount(DEPOSIT, decimals) + held) },
    deposit.tokenProgram,
  ]);

  const strategyId = `strat_payout_fork_${entry.provider}`;
  await getDb(env).execute(
    `INSERT INTO earn_strategies (id, provider, provider_reference, name, source_kind,
     deposit_mints, share_mint, apy_type, liquidity_term, environment, host_cluster)
   VALUES (?, ?, ?, ?, 'defi', ?::jsonb, ?, 'variable', 'instant', 'production', 'mainnet-beta')`,
    [
      strategyId,
      entry.provider,
      providerReference,
      entry.provider,
      JSON.stringify([tokenMint]),
      shareMint,
    ]
  );
  const deposited = await settle(
    (
      await buildWalletDepositTransaction(env, {
        organizationId: ORG,
        projectId: PROJECT,
        provider: entry.provider,
        strategyId,
        providerReference,
        ownerAddress: owner,
        tokenMint,
        shareMint,
        label: entry.provider,
        exposureFigures: {
          provider: entry.provider,
          host_cluster: "mainnet-beta",
          environment: "production",
          figures_status: "awaiting_metrics",
          metrics_observed_at: null,
          risk_metadata: {},
        },
        amount: DEPOSIT,
        slippageBps: 50,
      })
    ).built.unsigned_transaction,
    signer
  );
  assert.equal(deposited.err, null, deposited.logs.join("\n"));
  assert.equal(await balanceOf(deposit.ata), held);

  const withdrawal = async (swapAtoms: (quoteAtoms: bigint) => bigint) => {
    const [position] = await client.readVaultPositions(runtime, {
      providerReferences: [providerReference],
      owner,
    });
    if (!position) throw new Error("The deposit left no position");
    if (!("quoteVaultWithdrawal" in client)) throw new Error("No withdrawal quote");
    const quote = await client.quoteVaultWithdrawal(runtime, {
      providerReference,
      shares: position.shares,
    });
    const quoteAtoms = parseDecimalAmount(quote.assetsOut, decimals);
    return buildWalletWithdrawalTransaction(env, {
      organizationId: ORG,
      projectId: PROJECT,
      provider: entry.provider,
      positionId: null,
      vaultAddress: providerReference,
      tokenMint,
      shareMint,
      ownerAddress: owner,
      label: entry.provider,
      shareAtaRentFunder: null,
      shares: position.shares,
      minAmountOut: entry.exitMinimum
        ? formatDecimalAmount((quoteAtoms * 999n) / 1000n, decimals)
        : undefined,
      payoutSwap: {
        mint: payoutMint,
        inputAmount: formatDecimalAmount(swapAtoms(quoteAtoms), decimals),
        slippageBps: 50,
      },
    });
  };

  // 2. A swap that would spend 1 token more than the exit pays. The owner's 50 cover it, so
  // Jupiter has funds; only the balance check can refuse it.
  simulationLogs.length = 0;
  const unit = parseDecimalAmount("1", decimals);
  const refused = await withdrawal((quoteAtoms) => quoteAtoms + unit).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(refused instanceof AppError, `Expected a refusal, got ${String(refused)}`);
  assert.equal(refused.details?.cause, "short_payout", refused.message);
  assert.ok(
    simulationLogs.some((logs) =>
      logs.some((line) => line.startsWith(`Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed`))
    ),
    "Lighthouse did not refuse the swap"
  );

  // 1. The honest build, then a credit to the owner's account before signing.
  await delay(2_100);
  const built = await withdrawal((quoteAtoms) => quoteAtoms - PAYOUT_SWAP_ROUNDING_ATOMS);
  const memory = memoryAccountOf(built.unsigned_transaction);
  const credit = parseDecimalAmount("5", decimals);
  await cheat("surfnet_setTokenAccount", [
    owner,
    tokenMint,
    { amount: Number(held + credit) },
    deposit.tokenProgram,
  ]);
  const landed = await settle(built.unsigned_transaction, signer);
  assert.equal(landed.err, null, landed.logs.join("\n"));
  assert.ok(
    landed.logs.includes(`Program ${JUPITER_SWAP_PROGRAM} success`),
    landed.logs.join("\n")
  );
  assert.equal(
    landed.logs.filter((line) => line === `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`).length,
    3,
    landed.logs.join("\n")
  );
  const after = await balanceOf(deposit.ata);
  assert.ok(after >= held + credit, `The swap spent the owner's own tokens: ${after}`);
  assert.ok((await balanceOf(payout.ata)) > 0n, "No payout delivered");
  assert.equal(await balanceOf(share.ata), 0n, "Shares left behind");
  assert.equal(await exists(memory), false, "The memory account was not closed");

  process.stdout.write(
    `${entry.provider}: refused short swap; landed ${landed.signature} (${landed.bytes} bytes, slot ${landed.slot}); kept ${formatDecimalAmount(after, decimals)} of the deposit token\n`
  );
}

const WELL_KNOWN_TOKENS_BY_MINT = new Map(
  Object.values(WELL_KNOWN_TOKENS).flatMap((token) => {
    const mint = token.mints[MAINNET];
    return mint === undefined ? [] : [[mint.address, mint.decimals] as const];
  })
);

async function seedProject(env: Env): Promise<void> {
  await getDb(env).transaction(async (executor) => {
    await executor.execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)",
      [ORG, "Earn Payout Fork", "earn-payout-fork", "enterprise", "active"]
    );
    await executor.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')",
      [USER, "earn-payout-fork@example.test"]
    );
    await executor.execute(
      `INSERT INTO projects (id, organization_id, name, slug, environment, status, created_by)
       VALUES (?, ?, 'Default Production Project', 'default-production', 'production', 'active', ?)`,
      [PROJECT, ORG, USER]
    );
  });
}

await runInEnvironmentClusterScope("production", async () => {
  const rpc = createClusterRpc();
  assert.equal(await rpc.getGenesisHash().send(), GENESIS_HASH_BY_CLUSTER[MAINNET]);
  const slot = await rpc.getSlot().send();
  await cheat("surfnet_timeTravel", [{ absoluteSlot: Number(slot) + 45 }]);

  const postgres = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("earn_payout_fork_test")
    .start();
  const liveFetch = globalThis.fetch;
  try {
    const databaseUrl = postgres.getConnectionUri();
    await runPostgresMigrations({
      databaseUrl,
      migrationsDir: fileURLToPath(new URL("../src/db/migrations/postgres", import.meta.url)),
    });
    const env: Env = {
      ENVIRONMENT: "development",
      API_VERSION: "v1",
      DATABASE_URL: databaseUrl,
      JUPITER_SWAP_API_URL: JUPITER_BUILD_URL,
      // Preserve the production credential check and use Jupiter's public route service.
      JUPITER_SWAP_API_KEY: "surfpool-keyless",
    };
    globalThis.fetch = async (request, init) => {
      const url =
        typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
      if (url.startsWith(`${JUPITER_BUILD_URL}/build?`)) {
        const headers = new Headers(init?.headers);
        headers.delete("x-api-key");
        // Public Jupiter traffic is limited to one request every two seconds.
        await delay(2_100);
        return liveFetch(request, { ...init, headers });
      }
      const response = await liveFetch(request, init);
      // Record what each simulation logged, to tell Lighthouse's refusal from Jupiter's.
      if (
        url.startsWith(forkUrl.origin) &&
        typeof init?.body === "string" &&
        init.body.includes('"simulateTransaction"')
      ) {
        const reply = simulationReplySchema.safeParse(await response.clone().json());
        const logs = reply.success ? reply.data.result?.value?.logs : undefined;
        if (logs) simulationLogs.push(logs);
      }
      return response;
    };
    await runWithSystemDatabaseIdentity("earn-payout-fork-proof", async () => {
      await seedProject(env);
      const failures: Error[] = [];
      for (const entry of cases) {
        try {
          await verifyPayout(env, entry);
        } catch (cause) {
          failures.push(new Error(`${entry.provider} payout fork proof failed`, { cause }));
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, "Earn payout fork proof failed");
    });
  } finally {
    globalThis.fetch = liveFetch;
    try {
      await closeDatabasePools();
    } finally {
      await postgres.stop();
    }
  }
});
