// Opt-in mainnet fork proof. Only unsigned simulation, never submit a transaction.
import assert from "node:assert/strict";
import { supportsVaultDepositQuote } from "@sdp/earn/capabilities";
import { createClusterRpc } from "@sdp/rpc/factory";
import { formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { z } from "zod";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { resolveVaultDirectClient } from "@/services/earn/execution-registry";
import { createDepositSwapBuilder, LIGHTHOUSE } from "@/services/earn/jupiter-ledger-refund";
import {
  bufferedComputeUnitLimit,
  MAX_COMPUTE_UNIT_LIMIT,
  withComputeUnitLimit,
} from "@/services/earn/jupiter-swap.service";
import { earnRuntime } from "@/services/earn/runtime";
import { strategyOutputFloor } from "@/services/earn/strategy-terms";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import {
  compileUnsignedVaultTransaction,
  simulateVaultPlan,
} from "@/services/earn/vault-execution.service";
import { bindSwapDeposit } from "@/services/earn/vault-wallet.service";
import type { Env } from "@/types/env";

const fork = new URL(process.env.EARN_SWAP_FORK_RPC_URL ?? "http://127.0.0.1:8899");
assert(
  fork.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(fork.hostname) &&
    !fork.username &&
    !fork.password,
  "Use a loopback Surfpool fork"
);
for (const name of Object.keys(process.env)) {
  if (name.startsWith("SOLANA_RPC_") && name.endsWith("_MAINNET_API_KEY_URL"))
    delete process.env[name];
}
process.env.SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL = fork.toString();
const env: Env = {
  ENVIRONMENT: "development",
  API_VERSION: "v1",
  JUPITER_SWAP_API_KEY: process.env.JUPITER_SWAP_API_KEY,
};
assert(env.JUPITER_SWAP_API_KEY, "Missing JUPITER_SWAP_API_KEY");
const usdt = address(WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address);
const usdc = address(WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address);

async function cheat(method: string, params: unknown[]) {
  const res = await fetch(fork, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert(res.ok);
  const body = z
    .object({ error: z.object({ message: z.string() }).optional() })
    .parse(await res.json());
  if (body.error) throw new Error(body.error.message);
}

async function verify(provider: string, providerReference: string) {
  process.stdout.write(`Checking ${provider} ${providerReference}\n`);
  const rpc = createClusterRpc();
  const owner = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
  const ata = async (mint: Address, tokenProgram: Address = TOKEN_PROGRAM_ADDRESS) =>
    (await findAssociatedTokenPda({ owner, mint, tokenProgram }))[0];
  const deadline = createVaultDeadline(120000);
  const client = resolveVaultDirectClient(env, provider, deadline);
  assert(client && supportsVaultDepositQuote(client));
  const runtime = earnRuntime(env);
  await cheat("surfnet_setAccount", [owner, { lamports: 1_000_000_000 }]);
  await cheat("surfnet_setTokenAccount", [
    owner,
    usdt,
    { amount: 1_000_000_000 },
    TOKEN_PROGRAM_ADDRESS,
  ]);
  for (const [opening, separate] of [
    [0n, false],
    [7_000_000n, false],
    [7_000_000n, true],
  ] as const) {
    const feePayer = !separate
      ? undefined
      : await getAddressFromPublicKey((await generateKeyPair()).publicKey);
    if (feePayer) {
      await cheat("surfnet_setAccount", [feePayer, { lamports: 1_000_000_000 }]);
    }
    if (opening > 0n) {
      await cheat("surfnet_setTokenAccount", [
        owner,
        usdc,
        { amount: Number(opening) },
        TOKEN_PROGRAM_ADDRESS,
      ]);
    }
    const build = createDepositSwapBuilder(
      env,
      deadline,
      {
        inputMint: usdt,
        outputMint: usdc,
        owner,
        payer: feePayer,
        amount: "1000",
        slippageBps: 2,
        sponsored: !!feePayer && provider !== "veda",
      },
      "prepare"
    );
    const swap = await build(true);
    assert(swap.refund);
    const amount = swap.refund.depositAmount;
    const quote = await client.quoteVaultDeposit(runtime, { providerReference, amount });
    assert.deepEqual(quote.blockingIssues, []);
    const minSharesOut = strategyOutputFloor(quote.sharesOut, quote.shareDecimals, 2);
    const deposit = await client.buildVaultDeposit(runtime, {
      providerReference,
      owner,
      amount,
      minSharesOut,
      rentPayer: feePayer,
    });
    assert.equal(deposit.assetIdentity.depositTokenMint, usdc);
    const share = address(deposit.assetIdentity.shareMint);
    const mintAccount = (await rpc.getAccountInfo(share, { encoding: "base64" }).send()).value;
    assert(mintAccount);
    const addresses = await Promise.all([ata(usdt), ata(usdc), ata(share, mintAccount.owner)]);
    const scope = { deadline, owner, expectedAssetIdentity: deposit.assetIdentity };
    const bound = bindSwapDeposit(deposit, swap, "ledger-refund-proof", true);
    const fee = feePayer
      ? ({ kind: "caller-provided", feePayer } as const)
      : ({ kind: "wallet-pays" } as const);
    const probe = await simulateVaultPlan({
      ...scope,
      plan: withComputeUnitLimit(bound, MAX_COMPUTE_UNIT_LIMIT),
      fee,
    });
    if (!probe.ok) throw new Error(probe.logs?.join("\n") || probe.error);
    const plan = withComputeUnitLimit(bound, bufferedComputeUnitLimit(probe.unitsConsumed));
    const sim = await simulateVaultPlan({
      ...scope,
      plan,
      fee,
      swapProbe: probe.prepared,
      sponsoredSwapPrograms:
        feePayer && provider !== "veda" ? client.sponsoredPrograms("mainnet-beta") : undefined,
    });
    if (!sim.ok) throw new Error(sim.logs?.join("\n") || sim.error);
    const { bytes } = compileUnsignedVaultTransaction({
      ...scope,
      plan,
      feePayer,
      prepared: sim.prepared,
    });
    const wire = getBase64EncodedWireTransaction(getTransactionDecoder().decode(bytes));
    async function simulate() {
      return (
        await rpc
          .simulateTransaction(wire, {
            encoding: "base64",
            sigVerify: false,
            replaceRecentBlockhash: true,
            accounts: { encoding: "base64", addresses },
          })
          .send()
      ).value;
    }
    const result = await simulate();
    assert(
      !result.err && result.accounts,
      result.logs?.join("\n") ?? "No post-simulation accounts"
    );
    const [refund, final, shares] = result.accounts.map((account) => {
      assert(account);
      return getTokenDecoder().decode(getBase64Encoder().encode(account.data[0])).amount;
    });
    assert.equal(final, opening);
    assert(refund > 0n && refund < 1_000_000_000n);
    assert(shares >= parseDecimalAmount(minSharesOut, quote.shareDecimals));
    process.stdout.write(
      `1000 USDT | ${amount} USDC deposit maximum | ${formatDecimalAmount(refund, 6)} USDT returned | USDC ${formatDecimalAmount(opening, 6)} -> ${formatDecimalAmount(final, 6)} | ${formatDecimalAmount(shares, quote.shareDecimals)} shares | ${bytes.length} bytes | ${result.unitsConsumed} CU\n`
    );
    // Force a zero refund allowance in a copy. The deposit must roll back.
    const guard = swap.refund.instructions[0];
    const guardBytes = Buffer.from(guard.data, "base64");
    guardBytes.writeBigUInt64LE(opening, 3);
    const capped = await simulateVaultPlan({
      ...scope,
      plan: {
        ...plan,
        instructions: plan.instructions.map((ix) =>
          ix === guard ? { ...ix, data: guardBytes.toString("base64") } : ix
        ),
      },
      fee,
      swapProbe: probe.prepared,
    });
    assert(
      !capped.ok && capped.logs.some((line) => line.includes(`${LIGHTHOUSE} failed`)),
      "Expected the refund cap to reject the simulation"
    );
    // A stale prepared balance must fail before the swap.
    await cheat("surfnet_setTokenAccount", [
      owner,
      usdc,
      { amount: Number(opening) + 1 },
      TOKEN_PROGRAM_ADDRESS,
    ]);
    const stale = await simulate();
    assert(stale.err && stale.logs?.some((line) => line.includes(`${LIGHTHOUSE} failed`)));
  }
}
await runInEnvironmentClusterScope("production", async () => {
  await verify("jupiter_lend", usdc);
  const veda = VEDA_MAINNET_VAULTS.find((v) => v.assetMint === usdc);
  assert(veda);
  await verify("veda", veda.vaultStateAddress);
  // biome-ignore lint/security/noSecrets: Public Steakhouse USDC vault on the Earn shelf.
  await verify("kamino", "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E");
  // biome-ignore lint/security/noSecrets: Public Commodity Yield USDC vault.
  await verify("kamino", "B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6");
  // biome-ignore lint/security/noSecrets: Public RockawayX USDC vault.
  await verify("kamino", "DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP");
});
