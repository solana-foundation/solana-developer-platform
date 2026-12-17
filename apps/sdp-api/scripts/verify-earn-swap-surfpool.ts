import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createClusterRpc } from "@sdp/rpc/factory";
import { confirmTransaction } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { withTransientRpcRetry } from "@sdp/rpc/transient";
import { parseDecimalAmount } from "@sdp/solana/amount";
import { earnShelfEntries } from "@sdp/types/earn-shelf";
import { JUPITER_LEND_EARN_PROGRAM_IDS, JUPITER_LEND_USDT } from "@sdp/types/jupiter-lend-programs";
import { KAMINO_KVAULT_PROGRAM_IDS } from "@sdp/types/kamino-programs";
import { VEDA_DEPLOYMENTS, VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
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
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { buildWalletDepositTransaction } from "@/services/earn/vault-wallet.service";
import type { Env } from "@/types/env";
import { runPostgresMigrations } from "./lib/run-postgres-migrations.mjs";

const MAINNET = "mainnet-beta";
const JUPITER_BUILD_URL = "https://api.jup.ag/swap/v2";
// biome-ignore lint/security/noSecrets: Public Jupiter program address.
const JUPITER_SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const USDC = WELL_KNOWN_TOKENS.USDC.mints[MAINNET].address;
const INPUT_AMOUNT = "25";
const ORG = "org_earn_swap_fork";
const USER = "usr_earn_swap_fork";
const PROJECT = "prj_earn_swap_fork";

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

async function tokenAccounts(owner: Address, mints: readonly string[]) {
  const rpc = createClusterRpc();
  const accounts = (
    await rpc.getMultipleAccounts(mints.map(address), { encoding: "base64" }).send()
  ).value;
  return Promise.all(
    mints.map(async (mint, i) => {
      const account = accounts[i];
      if (!account) throw new Error(`The fork is missing mint ${mint}`);
      const [ata] = await findAssociatedTokenPda({
        owner,
        mint: address(mint),
        tokenProgram: account.owner,
      });
      return { mint, ata, tokenProgram: account.owner };
    })
  );
}

async function balances(accounts: readonly Address[]) {
  const rpc = createClusterRpc();
  const { value } = await rpc
    .getMultipleAccounts(accounts, { commitment: "confirmed", encoding: "base64" })
    .send();
  return value.map((account) =>
    account === null
      ? 0n
      : getTokenDecoder().decode(getBase64Encoder().encode(account.data[0])).amount
  );
}

async function settle(unsigned: string, owner: CryptoKeyPair) {
  const bytes = getBase64Encoder().encode(unsigned);
  const transaction = getTransactionDecoder().decode(bytes);
  assert.equal(getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).version, 0);
  const signed = await partiallySignTransaction([owner], transaction);
  const wire = getBase64EncodedWireTransaction(signed);
  const rpc = createClusterRpc();
  // A cold fork can time out fetching account data. Retry the same signed
  // transaction once to preserve its identity and the state under test.
  const signature = await withTransientRpcRetry(
    () =>
      rpc
        .sendTransaction(wire, {
          encoding: "base64",
          skipPreflight: true,
        })
        .send(),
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

function requireParam(value: string | undefined, label: string): string {
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

const cases = [
  {
    provider: "kamino",
    // biome-ignore lint/security/noSecrets: Public Steakhouse USDC vault on the Earn shelf.
    reference: "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
    sourceSymbol: "USDG",
    depositProgram: KAMINO_KVAULT_PROGRAM_IDS[MAINNET],
  },
  {
    provider: "veda",
    reference: VEDA_MAINNET_VAULTS.find((vault) => vault.assetMint === USDC)?.vaultStateAddress,
    sourceSymbol: "USDT",
    depositProgram: VEDA_DEPLOYMENTS[MAINNET]?.vaultProgramAddress,
  },
  {
    provider: "jupiter_lend",
    reference: JUPITER_LEND_USDT.assetMint,
    sourceSymbol: "USDC",
    depositProgram: JUPITER_LEND_EARN_PROGRAM_IDS[MAINNET],
  },
] as const;

async function verifyDeposit(env: Env, entry: (typeof cases)[number]) {
  const providerReference = requireParam(entry.reference, "vault reference");
  const depositProgram = requireParam(entry.depositProgram, "vault program");
  assert.ok(
    earnShelfEntries(MAINNET).some(
      ({ provider, providerReference: reference }) =>
        provider === entry.provider && reference === providerReference
    ),
    `${providerReference} is off the Earn shelf`
  );
  const signer = await generateKeyPair();
  const owner = await getAddressFromPublicKey(signer.publicKey);
  const client = resolveVaultDirectClient(env, entry.provider, createVaultDeadline());
  if (!client) throw new Error(`No deposit client for ${entry.provider}`);
  const [position] = await client.readVaultPositions(earnRuntime(env), {
    providerReferences: [providerReference],
    owner,
  });
  if (!position || position.providerReference !== providerReference)
    throw new Error("Missing vault asset identity");
  const { tokenMint, shareMint } = position;
  const funding = WELL_KNOWN_TOKENS[entry.sourceSymbol].mints[MAINNET];
  const inputAtoms = parseDecimalAmount(INPUT_AMOUNT, funding.decimals);
  const [source, deposit, share] = await tokenAccounts(owner, [
    funding.address,
    tokenMint,
    shareMint,
  ]);
  if (!source || !deposit || !share) throw new Error("Missing token account identities");
  const watched = [source.ata, deposit.ata, share.ata];
  await cheat("surfnet_setAccount", [owner, { lamports: 1_000_000_000 }]);
  await cheat("surfnet_setTokenAccount", [
    owner,
    source.mint,
    { amount: Number(inputAtoms * 2n) },
    source.tokenProgram,
  ]);
  const strategyId = `strat_fork_${entry.provider}`;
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
  const prepare = () =>
    buildWalletDepositTransaction(env, {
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
      amount: INPUT_AMOUNT,
      slippageBps: 50,
      swap: { sourceTokenMint: source.mint, slippageBps: 50 },
    });

  const success = await settle((await prepare()).built.unsigned_transaction, signer);
  assert.equal(success.err, null, success.logs.join("\n"));
  assert.ok(success.logs.includes(`Program ${JUPITER_SWAP_PROGRAM} success`));
  assert.ok(success.logs.includes(`Program ${depositProgram} success`));
  const before = await balances(watched);
  const [fundingBalance, , shareBalance] = before;
  assert.equal(fundingBalance, inputAtoms);
  assert.ok(shareBalance !== undefined && shareBalance > 0n, "Deposit did not mint shares");

  // The exact simulation-passed bytes now encounter a frozen share account.
  // No swap account, program, or prepared instruction is changed.
  const refused = await prepare();
  await cheat("surfnet_setTokenAccount", [
    owner,
    share.mint,
    { state: "frozen" },
    share.tokenProgram,
  ]);
  const failure = await settle(refused.built.unsigned_transaction, signer);
  assert.notEqual(failure.err, null);
  const swapLanded = failure.logs.indexOf(`Program ${JUPITER_SWAP_PROGRAM} success`);
  const depositFailed = failure.logs.findIndex((log) =>
    log.startsWith(`Program ${depositProgram} failed:`)
  );
  assert.ok(swapLanded >= 0, failure.logs.join("\n"));
  assert.ok(depositFailed > swapLanded, failure.logs.join("\n"));
  assert.deepEqual(await balances(watched), before);

  if (entry.provider === "kamino") {
    await cheat("surfnet_setTokenAccount", [
      owner,
      share.mint,
      { state: "initialized" },
      share.tokenProgram,
    ]);
    const swapRefused = await prepare();
    await cheat("surfnet_setTokenAccount", [
      owner,
      source.mint,
      { amount: 0 },
      source.tokenProgram,
    ]);
    const afterDrain = await balances(watched);
    const swapFailure = await settle(swapRefused.built.unsigned_transaction, signer);
    assert.notEqual(swapFailure.err, null);
    assert.ok(
      swapFailure.logs.some((log) => log.startsWith(`Program ${JUPITER_SWAP_PROGRAM} failed:`)),
      swapFailure.logs.join("\n")
    );
    assert.ok(
      !swapFailure.logs.some((log) => log.startsWith(`Program ${depositProgram} invoke`)),
      "Vault executed after the swap failed"
    );
    assert.deepEqual(await balances(watched), afterDrain);
    process.stdout.write(
      `kamino fork swap failure: ${swapFailure.signature} (slot ${swapFailure.slot})\n`
    );
  }

  process.stdout.write(
    `${entry.provider} fork transactions: landed ${success.signature} (${success.bytes} bytes, slot ${success.slot}), rolled back ${failure.signature} (${failure.bytes} bytes, slot ${failure.slot})\n`
  );
}

async function seedProject(env: Env): Promise<void> {
  const db = getDb(env);
  await db.transaction(async (executor) => {
    await executor.execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)",
      [ORG, "Earn Fork", "earn-fork", "enterprise", "active"]
    );
    await executor.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')",
      [USER, "earn-fork@example.test"]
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
  // Let lazy clones catch up without jumping an hour past live swap prices.
  await cheat("surfnet_timeTravel", [{ absoluteSlot: Number(slot) + 45 }]);

  const postgres = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("earn_swap_fork_test")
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
    const routes = new Map<string, Response>();
    globalThis.fetch = async (request, init) => {
      if (typeof request !== "string" || !request.startsWith(`${JUPITER_BUILD_URL}/build?`)) {
        return liveFetch(request, init);
      }
      // Reuse the same live route for both cases and change only deposit state.
      const captured = routes.get(request);
      if (captured) return captured.clone();
      const headers = new Headers(init?.headers);
      headers.delete("x-api-key");
      // Public Jupiter traffic is limited to one request every two seconds.
      await delay(2_100);
      const response = await liveFetch(request, { ...init, headers });
      if (response.ok) routes.set(request, response.clone());
      return response;
    };
    await runWithSystemDatabaseIdentity("earn-swap-fork-proof", async () => {
      await seedProject(env);
      const failures: Error[] = [];
      for (const entry of cases) {
        try {
          await verifyDeposit(env, entry);
        } catch (cause) {
          failures.push(new Error(`${entry.provider} fork proof failed`, { cause }));
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, "Earn swap fork proof failed");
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
