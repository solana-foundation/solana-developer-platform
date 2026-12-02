import { setTimeout as delay } from "node:timers/promises";
import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import { confirmTransaction } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { resolveVaultDirectClient } from "./execution-registry";
import { earnRuntime } from "./runtime";
import { createVaultDeadline } from "./vault-deadline";
import { buildWalletDepositTransaction } from "./vault-wallet.service";

// Point EARN_SWAP_FORK_RPC_URL at a loopback Surfpool fork of mainnet, then run
// pnpm --filter @sdp/api exec vitest run src/services/earn/vault-deposit.surfpool.test.ts
const enabled = process.env.EARN_SWAP_FORK_RPC_URL !== undefined;
const MAINNET = "mainnet-beta";
const JUPITER_BUILD_URL = "https://api.jup.ag/swap/v2";
const JUPITER_SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const USDC = WELL_KNOWN_TOKENS.USDC.mints[MAINNET].address;
const INPUT_AMOUNT = "25";
const ORG = "org_earn_swap_fork";
const USER = "usr_earn_swap_fork";
let forkUrl: URL;
let projectId: string;

// The provider API supports public builds. Strip the test marker so the real
// builder can keep its normal credential check and instruction admission.
const forkEnv = {
  ...env,
  JUPITER_SWAP_API_URL: JUPITER_BUILD_URL,
  JUPITER_SWAP_API_KEY: "surfpool-keyless",
};

function mainnet<T>(work: () => Promise<T>): Promise<T> {
  return runInClusterScope({ projectId: null, environment: "production" }, work);
}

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
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(unsigned));
  expect(getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).version).toBe(0);
  const signed = await partiallySignTransaction([owner], transaction);
  const rpc = createClusterRpc();
  const signature = await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), {
      encoding: "base64",
      skipPreflight: true,
    })
    .send();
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
    bytes: Buffer.byteLength(unsigned, "base64"),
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
    // The shelf's USDC vault, also used in the Kamino SDK smoke suite.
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

describe.skipIf(!enabled)("atomic Earn deposits on a mainnet fork", () => {
  beforeAll(async () => {
    forkUrl = new URL(requireParam(process.env.EARN_SWAP_FORK_RPC_URL, "fork RPC URL"));
    expect(forkUrl.protocol).toBe("http:");
    expect(["127.0.0.1", "localhost", "[::1]"]).toContain(forkUrl.hostname);
    expect(forkUrl.username).toBe("");
    expect(forkUrl.password).toBe("");
    vi.stubEnv("SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL", forkUrl.toString());
    const liveFetch = globalThis.fetch;
    const routes = new Map<string, Response>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      if (typeof request !== "string" || !request.startsWith(`${JUPITER_BUILD_URL}/build?`)) {
        return liveFetch(request, init);
      }
      // Reuse the same live route for both cases so only deposit state changes.
      const captured = routes.get(request);
      if (captured) return captured.clone();
      const headers = new Headers(init?.headers);
      headers.delete("x-api-key");
      // Public Jupiter traffic is limited to one request every two seconds.
      await delay(2_100);
      const response = await liveFetch(request, { ...init, headers });
      if (response.ok) routes.set(request, response.clone());
      return response;
    });
    const db = getDb(env);
    await db.execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)",
      [ORG, "Earn Fork", "earn-fork", "enterprise", "active"]
    );
    await db.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')",
      [USER, "earn-fork@example.test"]
    );
    projectId = (
      await seedDefaultProjects(db, { organizationId: ORG, createdBy: USER, members: [] })
    ).production.id;
    await mainnet(async () => {
      const rpc = createClusterRpc();
      expect(await rpc.getGenesisHash().send()).toBe(GENESIS_HASH_BY_CLUSTER[MAINNET]);
      const slot = await rpc.getSlot().send();
      // Lazy clones can carry an upstream slot slightly ahead of the fork.
      await cheat("surfnet_timeTravel", [{ absoluteSlot: Number(slot) + 10_000 }]);
    });
  }, 60_000);

  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(cases)(
    "$provider rolls back the swap when the deposit fails",
    async (entry) => {
      await mainnet(async () => {
        const providerReference = requireParam(entry.reference, "vault reference");
        const depositProgram = requireParam(entry.depositProgram, "vault program");
        expect(earnShelfEntries(MAINNET)).toContainEqual({
          provider: entry.provider,
          providerReference,
        });
        const signer = await generateKeyPair();
        const owner = await getAddressFromPublicKey(signer.publicKey);
        const client = resolveVaultDirectClient(forkEnv, entry.provider, createVaultDeadline());
        if (!client) throw new Error(`No deposit client for ${entry.provider}`);
        const [position] = await client.readVaultPositions(earnRuntime(forkEnv), {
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
          buildWalletDepositTransaction(forkEnv, {
            organizationId: ORG,
            projectId,
            provider: entry.provider,
            strategyId,
            providerReference,
            ownerAddress: owner,
            tokenMint,
            shareMint,
            label: entry.provider,
            riskMetadata: {},
            amount: INPUT_AMOUNT,
            slippageBps: 50,
            swap: { sourceTokenMint: source.mint, slippageBps: 50 },
          });

        const success = await settle((await prepare()).built.unsigned_transaction, signer);
        expect(success.err, success.logs.join("\n")).toBeNull();
        expect(success.logs).toContain(`Program ${JUPITER_SWAP_PROGRAM} success`);
        expect(success.logs).toContain(`Program ${depositProgram} success`);
        const before = await balances(watched);
        expect(before[0]).toBe(inputAtoms);
        expect(before[2]).toBeGreaterThan(0n);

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
        expect(failure.err).not.toBeNull();
        const swapLanded = failure.logs.indexOf(`Program ${JUPITER_SWAP_PROGRAM} success`);
        const depositFailed = failure.logs.findIndex((log) =>
          log.startsWith(`Program ${depositProgram} failed:`)
        );
        expect(swapLanded, failure.logs.join("\n")).toBeGreaterThanOrEqual(0);
        expect(depositFailed, failure.logs.join("\n")).toBeGreaterThan(swapLanded);
        expect(await balances(watched)).toEqual(before);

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
          expect(swapFailure.err).not.toBeNull();
          expect(
            swapFailure.logs.some((log) =>
              log.startsWith(`Program ${JUPITER_SWAP_PROGRAM} failed:`)
            ),
            swapFailure.logs.join("\n")
          ).toBe(true);
          expect(
            swapFailure.logs.some((log) => log.startsWith(`Program ${depositProgram} invoke`))
          ).toBe(false);
          expect(await balances(watched)).toEqual(afterDrain);
          process.stdout.write(
            `kamino fork swap failure: ${swapFailure.signature} (slot ${swapFailure.slot})\n`
          );
        }

        process.stdout.write(
          `${entry.provider} fork transactions: landed ${success.signature} (${success.bytes} bytes, slot ${success.slot}), rolled back ${failure.signature} (${failure.bytes} bytes, slot ${failure.slot})\n`
        );
      });
    },
    180_000
  );
});
