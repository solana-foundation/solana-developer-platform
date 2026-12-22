import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { supportsVaultDepositQuote } from "@sdp/earn/capabilities";
import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { confirmTransaction } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { formatDecimalAmount, parseTokenAmount } from "@sdp/solana/amount";
import { HASTRA_DEPLOYMENTS } from "@sdp/types/hastra-programs";
import { GENESIS_HASH_BY_CLUSTER, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { z } from "zod";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import {
  resolveVaultDirectClient,
  resolveVaultParRedemptionClient,
} from "@/services/earn/execution-registry";
import { earnRuntime } from "@/services/earn/runtime";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import type { Env } from "@/types/env";

/**
 * Prove Hastra PRIME's par lifecycle against a Mainnet fork: SDP's builders, Hastra's live
 * v0.0.6 programs, Chainlink price and mint state, all real.
 *
 * 1. Deposit USDC -> wYLDS -> PRIME and read the position back.
 * 2. Send lamports to the owner's request PDA first, then open a par request over it: Anchor's
 *    `init` must create the request over the prefunded system account.
 * 3. Settle it as Hastra's operator would (`complete_redeem`), after the fork adds a test key to
 *    vault-mint's rewards administrators, and check the USDC credit, the closed request and the
 *    decoded lifecycle events.
 * 4. Do the same for a $50 request, well under Hastra's documented $2,000 batching figure.
 * 5. Deposit from another wallet, request, cancel: the wYLDS stays as `parIntermediate`.
 * 6. Reopen that wallet's request: refused while the cancel is in the 201 most recent blocks,
 *    admitted once the fork has moved past them.
 *
 * Needs Surfpool 1.11 or later.
 * surfpool start --rpc-url https://api.mainnet.solana.com --no-deploy --no-tui --no-studio
 * EARN_SWAP_FORK_RPC_URL=http://127.0.0.1:8899 pnpm --filter @sdp/api verify:earn-hastra:surfpool
 */

const MAINNET = "mainnet-beta";
const DEPOSIT = "3000";
const SMALL_DEPOSIT = "50";
const CANCEL_DEPOSIT = "10";
const TOKEN_PROGRAM = TOKEN_PROGRAM_ADDRESS;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const mainnetDeployment = HASTRA_DEPLOYMENTS[MAINNET];
if (!mainnetDeployment) throw new Error("Hastra has no verified mainnet deployment");
const deployment = mainnetDeployment;
const USDC = WELL_KNOWN_TOKENS.USDC.mints[MAINNET].address;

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

async function cheat(method: string, params: readonly unknown[]): Promise<void> {
  const response = await fetch(forkUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  // Callers only need to know the cheatcode applied; its result is never read.
  const { error } = z
    .object({ error: z.object({ message: z.string() }).optional() })
    .parse(await response.json());
  if (error) throw new Error(`${method}: ${error.message}`);
}

const ata = async (owner: Address, mint: string) =>
  (
    await findAssociatedTokenPda({
      owner,
      mint: address(mint),
      tokenProgram: address(TOKEN_PROGRAM),
    })
  )[0];

async function rawAccount(account: Address) {
  const { value } = await createClusterRpc()
    .getAccountInfo(account, { commitment: "confirmed", encoding: "base64" })
    .send();
  return value === null
    ? null
    : { ...value, bytes: Buffer.from(getBase64Encoder().encode(value.data[0])) };
}

async function balanceOf(account: Address): Promise<bigint> {
  const value = await rawAccount(account);
  return value === null ? 0n : getTokenDecoder().decode(value.bytes).amount;
}

/** The plan's wire role, which is kit's `AccountRole` numbering; refuse anything else. */
const ACCOUNT_ROLES = [
  AccountRole.READONLY,
  AccountRole.WRITABLE,
  AccountRole.READONLY_SIGNER,
  AccountRole.WRITABLE_SIGNER,
] as const;
function accountRole(role: number): AccountRole {
  const known = ACCOUNT_ROLES[role];
  if (known === undefined) throw new Error(`Unknown account role ${role}`);
  return known;
}

const toInstruction = (ix: EarnVaultTransactionPlan["instructions"][number]): Instruction => ({
  programAddress: address(ix.programAddress),
  accounts: ix.accounts.map((account) => ({
    address: address(account.address),
    role: accountRole(account.role),
  })),
  data: Buffer.from(ix.data, "base64"),
});

async function send(instructions: Instruction[], payer: Address, signers: CryptoKeyPair[]) {
  const rpc = createClusterRpc();
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const signed = await signTransaction(signers, compileTransaction(message));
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
  const logs = landed?.meta?.logMessages;
  if (!logs) throw new Error(`The fork returned no logs for ${signature}`);
  assert.equal(confirmation.err, null, logs.join("\n"));
  if (landed?.blockTime == null)
    throw new Error(`The fork returned no block time for ${signature}`);
  return { signature, logs: [...logs], blockTime: String(landed.blockTime) };
}

const sendPlan = (plan: EarnVaultTransactionPlan, owner: Address, signer: CryptoKeyPair) =>
  send(plan.instructions.map(toInstruction), owner, [signer]);

async function fundedWallet(usdc: string) {
  const signer = await generateKeyPair();
  const owner = await getAddressFromPublicKey(signer.publicKey);
  await cheat("surfnet_setAccount", [owner, { lamports: 1_000_000_000 }]);
  await cheat("surfnet_setTokenAccount", [
    owner,
    USDC,
    { amount: Number(parseTokenAmount(usdc, 6)) },
    TOKEN_PROGRAM,
  ]);
  return { signer, owner };
}

/** Put `admin` first among vault-mint's rewards administrators, on the fork only. */
async function grantRewardsAdministrator(admin: Address) {
  const [config] = await getProgramDerivedAddress({
    programAddress: address(deployment.vaultMintProgramAddress),
    seeds: ["config"],
  });
  const account = await rawAccount(config);
  if (!account) throw new Error("The fork is missing vault-mint's config");
  const data = Buffer.from(account.bytes);
  // Config: discriminator, vault, mint, freeze_administrators: Vec<Pubkey>, rewards_administrators.
  const freezeCount = data.readUInt32LE(72);
  const rewardsAt = 76 + 32 * freezeCount;
  const rewardsCount = data.readUInt32LE(rewardsAt);
  assert.ok(rewardsCount > 0, "vault-mint has no rewards administrator to replace");
  Buffer.from(getAddressEncoder().encode(admin)).copy(data, rewardsAt + 4);
  await cheat("surfnet_setAccount", [config, { data: data.toString("hex") }]);
  // Then vault_authority and redeem_vault.
  const redeemAt = rewardsAt + 4 + 32 * rewardsCount + 32;
  const redeemVault = getAddressDecoder().decode(data.subarray(redeemAt, redeemAt + 32));
  return { config, redeemVault };
}

/** Make sure the redeem vault can pay `atoms`, as Hastra's operator would before settling. */
async function fundRedeemVault(redeemVault: Address, atoms: bigint) {
  const account = await rawAccount(redeemVault);
  if (!account) throw new Error("The fork is missing Hastra's redeem vault");
  const data = Buffer.from(account.bytes);
  if (data.readBigUInt64LE(64) >= atoms) return;
  data.writeBigUInt64LE(atoms, 64);
  await cheat("surfnet_setAccount", [redeemVault, { data: data.toString("hex") }]);
}

function completeRedeem(args: {
  admin: Address;
  user: Address;
  request: Address;
  userWylds: Address;
  userUsdc: Address;
  redeemVault: Address;
  redeemAuthority: Address;
  config: Address;
  amount: bigint;
}): Instruction {
  const discriminator = createHash("sha256").update("global:complete_redeem").digest();
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(args.amount);
  return {
    programAddress: address(deployment.vaultMintProgramAddress),
    accounts: [
      { address: args.admin, role: AccountRole.READONLY_SIGNER },
      { address: args.user, role: AccountRole.WRITABLE },
      { address: args.request, role: AccountRole.WRITABLE },
      { address: args.userWylds, role: AccountRole.WRITABLE },
      { address: args.userUsdc, role: AccountRole.WRITABLE },
      { address: args.redeemVault, role: AccountRole.WRITABLE },
      { address: address(deployment.wYldsMint), role: AccountRole.WRITABLE },
      { address: args.redeemAuthority, role: AccountRole.READONLY },
      { address: args.config, role: AccountRole.READONLY },
      { address: address(TOKEN_PROGRAM), role: AccountRole.READONLY },
    ],
    data: Buffer.concat([discriminator.subarray(0, 8), amount]),
  };
}

const env: Env = { ENVIRONMENT: "development", API_VERSION: "v1" };

/** Fresh clients, so each operation gets its own deadline rather than sharing one for the run. */
function hastra() {
  const direct = resolveVaultDirectClient(env, "hastra", createVaultDeadline());
  const par = resolveVaultParRedemptionClient(env, "hastra", createVaultDeadline());
  if (!direct || !supportsVaultDepositQuote(direct) || !par) {
    throw new Error("The API resolved no Hastra client");
  }
  return { direct, par };
}

await runInEnvironmentClusterScope("production", async () => {
  const rpc = createClusterRpc();
  assert.equal(await rpc.getGenesisHash().send(), GENESIS_HASH_BY_CLUSTER[MAINNET]);
  const runtime = earnRuntime(env);
  const reference = { providerReference: deployment.primeMint };

  // 1. Deposit.
  const { signer, owner } = await fundedWallet(DEPOSIT);
  const quote = await hastra().direct.quoteVaultDeposit(runtime, { ...reference, amount: DEPOSIT });
  const deposit = await hastra().direct.buildVaultDeposit(runtime, {
    ...reference,
    owner,
    amount: DEPOSIT,
  });
  await sendPlan(deposit, owner, signer);
  const primeAta = await ata(owner, deployment.primeMint);
  const prime = await balanceOf(primeAta);
  assert.ok(prime > 0n, "the deposit minted no PRIME");
  const [position] = await hastra().direct.readVaultPositions(runtime, {
    owner,
    providerReferences: [],
  });
  assert.ok(position, "the deposit left no position");
  console.log(
    JSON.stringify({
      step: "deposit",
      usdcIn: DEPOSIT,
      quotedShares: quote.sharesOut,
      prime: position.shares,
      withdrawableShares: position.withdrawableShares,
      tokenValue: position.tokenValue,
    })
  );

  // 2. Dust the request PDA, then open the par request over it.
  const [request] = await getProgramDerivedAddress({
    programAddress: address(deployment.vaultMintProgramAddress),
    seeds: ["redemption_request", getAddressEncoder().encode(owner)],
  });
  await cheat("surfnet_setAccount", [request, { lamports: 1_000, owner: SYSTEM_PROGRAM }]);
  const dust = await rawAccount(request);
  assert.equal(dust?.owner, SYSTEM_PROGRAM);
  assert.equal(dust?.bytes.length, 0);
  assert.equal(
    (
      await hastra().par.readParRedemptionRequest(runtime, {
        ...reference,
        requestAddress: request,
      })
    ).status,
    "closedOrUnknown"
  );
  const parQuote = await hastra().par.quoteParRedemption(runtime, {
    ...reference,
    shares: position.shares,
  });
  assert.deepEqual(parQuote.blockingIssues, []);
  const requestPlan = await hastra().par.buildParRedemptionRequest(runtime, {
    ...reference,
    owner,
    shares: position.shares,
  });
  const requested = await sendPlan(requestPlan, owner, signer);
  const pending = await hastra().par.readParRedemptionRequest(runtime, {
    ...reference,
    requestAddress: request,
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.request?.intermediateAmount, parQuote.intermediateAmount);
  const requestedEvents = await hastra().par.decodeParRedemptionLifecycleEvents(runtime, {
    ...reference,
    requestAddress: request,
    logs: requested.logs,
    blockTime: requested.blockTime,
    shareDecimals: 6,
    assetDecimals: 6,
  });
  assert.ok(requestedEvents.some((event) => event.kind === "redemptionRequested"));
  console.log(
    JSON.stringify({
      step: "par request over a dusted PDA",
      shares: position.shares,
      wyldsDelegated: pending.request?.intermediateAmount,
      events: requestedEvents.map((event) => event.kind),
    })
  );

  // 3. Settle as Hastra's operator.
  const adminSigner = await generateKeyPair();
  const admin = await getAddressFromPublicKey(adminSigner.publicKey);
  await cheat("surfnet_setAccount", [admin, { lamports: 1_000_000_000 }]);
  const { config, redeemVault } = await grantRewardsAdministrator(admin);
  const [redeemAuthority] = await getProgramDerivedAddress({
    programAddress: address(deployment.vaultMintProgramAddress),
    seeds: ["redeem_vault_authority"],
  });
  const settleAsOperator = async (user: Address, userRequest: Address, wylds: string) => {
    const atoms = parseTokenAmount(wylds, 6);
    await fundRedeemVault(redeemVault, atoms);
    const userUsdc = await ata(user, USDC);
    const usdcBefore = await balanceOf(userUsdc);
    const completed = await send(
      [
        completeRedeem({
          admin,
          user,
          request: userRequest,
          userWylds: await ata(user, deployment.wYldsMint),
          userUsdc,
          redeemVault,
          redeemAuthority,
          config,
          amount: atoms,
        }),
      ],
      admin,
      [adminSigner]
    );
    const usdcCredit = (await balanceOf(userUsdc)) - usdcBefore;
    assert.equal(usdcCredit, atoms);
    assert.equal(await rawAccount(userRequest), null);
    const read = await hastra().par.readParRedemptionRequest(runtime, {
      ...reference,
      requestAddress: userRequest,
    });
    assert.equal(read.status, "closedOrUnknown");
    const events = await hastra().par.decodeParRedemptionLifecycleEvents(runtime, {
      ...reference,
      requestAddress: userRequest,
      logs: completed.logs,
      blockTime: completed.blockTime,
      shareDecimals: 6,
      assetDecimals: 6,
    });
    assert.ok(events.some((event) => event.kind === "redemptionFulfilled"));
    return { usdcCredit: formatDecimalAmount(usdcCredit, 6), events: events.map((e) => e.kind) };
  };
  console.log(
    JSON.stringify({
      step: "operator completion",
      ...(await settleAsOperator(owner, request, parQuote.intermediateAmount)),
    })
  );

  /** A fresh wallet that deposits `usdc` and opens a par request for its whole position. */
  const depositAndRequest = async (usdc: string) => {
    const wallet = await fundedWallet(usdc);
    await sendPlan(
      await hastra().direct.buildVaultDeposit(runtime, {
        ...reference,
        owner: wallet.owner,
        amount: usdc,
      }),
      wallet.owner,
      wallet.signer
    );
    const [held] = await hastra().direct.readVaultPositions(runtime, {
      owner: wallet.owner,
      providerReferences: [],
    });
    if (!held) throw new Error(`The ${usdc} USDC deposit left no position`);
    const quoted = await hastra().par.quoteParRedemption(runtime, {
      ...reference,
      shares: held.shares,
    });
    assert.deepEqual(quoted.blockingIssues, []);
    const plan = await hastra().par.buildParRedemptionRequest(runtime, {
      ...reference,
      owner: wallet.owner,
      shares: held.shares,
    });
    await sendPlan(plan, wallet.owner, wallet.signer);
    return {
      ...wallet,
      requestAddress: address(plan.requestAddress),
      wylds: quoted.intermediateAmount,
    };
  };

  // 4. A request well under Hastra's documented $2,000 batching figure settles the same way:
  //    the program has no such floor. Whether the real operator batches is off-chain policy.
  const small = await depositAndRequest(SMALL_DEPOSIT);
  console.log(
    JSON.stringify({
      step: "sub-$2,000 operator completion",
      usdcIn: SMALL_DEPOSIT,
      wyldsRequested: small.wylds,
      ...(await settleAsOperator(small.owner, small.requestAddress, small.wylds)),
    })
  );

  // 5. Another wallet requests and cancels.
  const cancelling = await depositAndRequest(CANCEL_DEPOSIT);
  const cancel = await hastra().par.buildParRedemptionCancel(runtime, {
    ...reference,
    owner: cancelling.owner,
    requestAddress: cancelling.requestAddress,
  });
  const cancelled = await sendPlan(cancel, cancelling.owner, cancelling.signer);
  const cancelEvents = await hastra().par.decodeParRedemptionLifecycleEvents(runtime, {
    ...reference,
    requestAddress: cancelling.requestAddress,
    logs: cancelled.logs,
    blockTime: cancelled.blockTime,
    shareDecimals: 6,
    assetDecimals: 6,
  });
  assert.ok(cancelEvents.some((event) => event.kind === "redemptionCancelled"));
  const [afterCancel] = await hastra().direct.readVaultPositions(runtime, {
    owner: cancelling.owner,
    providerReferences: [],
  });
  assert.equal(afterCancel?.parIntermediate?.amount, cancel.redemptionAmount);
  console.log(
    JSON.stringify({
      step: "request then cancel",
      wyldsRetained: afterCancel?.parIntermediate?.amount,
      events: cancelEvents.map((event) => event.kind),
    })
  );

  // 6. The cancelled request's address is reused only once its close leaves the 201 most
  //    recent blocks: refused at once, admitted after the fork moves past the window.
  const retained = afterCancel?.parIntermediate?.amount;
  if (!retained) throw new Error("The cancel left no wYLDS to redeem");
  const reRequest = () =>
    hastra().par.buildParRedemptionRequest(runtime, {
      ...reference,
      owner: cancelling.owner,
      intermediateAmount: retained,
    });
  await assert.rejects(reRequest, /closed too recently/);
  // Time travel skips slots without producing blocks, and the window counts produced
  // blocks, so wait for the fork to produce 201 of them (about 45 seconds).
  const waitStarted = Date.now();
  let reopened: Awaited<ReturnType<typeof reRequest>> | undefined;
  while (!reopened) {
    if (Date.now() - waitStarted > 180_000) throw new Error("The reuse window never passed");
    await delay(5_000);
    reopened = await reRequest().catch((error: unknown) => {
      if (error instanceof Error && /closed too recently/.test(error.message)) return undefined;
      throw error;
    });
  }
  await sendPlan(reopened, cancelling.owner, cancelling.signer);
  console.log(
    JSON.stringify({
      step: "reuse after the recent-block window",
      refusedRightAfterCancel: true,
      admittedAfterSeconds: Math.round((Date.now() - waitStarted) / 1_000),
      reopenedFor: reopened.expectedRequest.intermediateAmount,
    })
  );
});
