import assert from "node:assert/strict";
import { open } from "node:fs/promises";
import path from "node:path";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import { GENESIS_HASH_BY_CLUSTER, SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { z } from "zod";

export const origin = "http://localhost:3037";
export const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
export const mint = { sol: SOL_MINT, usdc };
// JSON-RPC successes omit error. Match the request ID and reject mixed results.
export const rpcSuccess = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  error: z.never().optional(),
  result: z.unknown(),
});
export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
export const amounts = { sol: "0.001", usdc: "0.01", deposit: "1", withdraw: "0.1" };
export type Movement = keyof typeof amounts;

export const settings = z
  .strictObject({
    projectId: z.string().regex(/^prj_[a-zA-Z0-9_-]+$/),
    vaultId: z.string().regex(/^\d+$/),
    source: address,
    editorId: identifier.optional(),
    payment: z
      .strictObject({
        contact: z.string().min(1),
        account: z.string().min(1),
        destination: address,
      })
      .optional(),
    earn: z
      .strictObject({
        strategyId: z
          .string()
          .min(1)
          .regex(/^[a-zA-Z0-9:_-]+$/),
        program: address,
        positionId: z.string().min(1).optional(),
      })
      .optional(),
  })
  .refine((s) => s.payment?.destination !== s.source, "Choose a separate recipient you control");
export type Settings = z.infer<typeof settings>;

export function approvalDeadlineMs(value: string) {
  const instant = parseStoredTimestamp(value);
  assert(Number.isFinite(instant), "Invalid custody approval deadline");
  return instant;
}

export function requireSandbox(
  config: Settings,
  url: string,
  environment: unknown,
  genesis: unknown
) {
  const page = new URL(url);
  assert.equal(page.origin, origin);
  assert.equal(page.pathname.split("/")[1], "dashboard");
  assert.equal(page.pathname.split("/")[2], config.projectId);
  assert.equal(environment, "sandbox", "Choose an SDP Sandbox project");
  assert.equal(genesis, GENESIS_HASH_BY_CLUSTER.devnet, "Expected Solana devnet");
}

export function paymentGuard(
  config: Settings,
  walletId: string,
  step: "sol" | "usdc",
  body: unknown
) {
  assert(config.payment, "Configure payment first");
  z.strictObject({
    sourceCustodyWalletId: z.literal(walletId),
    destination: z.literal(config.payment.destination),
    counterpartyAccountId: identifier,
    token: z.literal(mint[step]),
    amount: z.literal(amounts[step]),
  }).parse(body);
}

export function requireAction(step: Movement, env: Readonly<Record<string, string | undefined>>) {
  assert.equal(env.FIREBLOCKS_SANDBOX_STEP, step, "Explicitly select one sandbox step");
  return z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .parse(env.FIREBLOCKS_SANDBOX_RUN);
}

// A walkthrough may only unwind the position from its own proved deposit.
// Re-check it against the live positions API before preparing the withdrawal.
export function depositPosition(lines: string, config: Settings, walletId: string) {
  assert(config.earn);
  const events: unknown[] = lines
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const submitted = events[0];
  const settled = events.at(-2);
  const verified = events.at(-1);
  z.object({
    step: z.literal("deposit"),
    projectId: z.literal(config.projectId),
    walletId: z.literal(walletId),
    source: z.literal(config.source),
    intent: z.object({ strategyId: z.literal(config.earn.strategyId) }),
  }).parse(submitted);
  const { positionId, custody } = z
    .object({
      positionId: z.string().min(1),
      custody: z.object({ signature: z.string().min(1) }),
    })
    .parse(settled);
  z.object({ finalized: z.object({ signature: z.literal(custody.signature) }) }).parse(verified);
  return positionId;
}

// A receipt keeps different JSON fields for intent, custody updates and chain proof.
export type ReceiptFields = Record<string, unknown>;

// Claim before forwarding the POST. An interrupted or ambiguous attempt stays claimed.
export async function claim(directory: string, run: string, step: Movement, intent: ReceiptFields) {
  const filename = path.join(directory, `${identifier.parse(run)}-${step}.jsonl`);
  const file = await open(filename, "wx", 0o600);
  async function record(event: ReceiptFields) {
    await file.appendFile(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
    await file.sync();
  }
  try {
    await record(intent);
  } catch (error) {
    await file.close();
    throw error;
  }
  return { record, close: () => file.close() };
}

const tokenBalance = z.object({
  mint: z.string(),
  owner: z.string().optional(),
  uiTokenAmount: z.object({ amount: z.string().regex(/^\d+$/) }),
});
// jsonParsed returns SPL Memo text directly. Only that program may supply a
// string, so malformed system instructions still fail receipt verification.
const instruction = z.union([
  z.object({
    programId: z.string(),
    parsed: z.object({ type: z.string(), info: z.unknown() }).optional(),
  }),
  z.object({
    programId: z.literal(MEMO_PROGRAM_ADDRESS),
    parsed: z.string().transform((info) => ({ type: "memo", info })),
  }),
]);
const landed = z.object({
  slot: z.number().int().positive(),
  meta: z.object({
    err: z.null(),
    fee: z.number().positive(),
    preTokenBalances: tokenBalance.array().optional(),
    postTokenBalances: tokenBalance.array().optional(),
  }),
  transaction: z.object({
    signatures: z.array(z.string()),
    message: z.object({
      accountKeys: z.array(z.object({ pubkey: z.string(), signer: z.boolean() })),
      instructions: z.array(instruction),
    }),
  }),
});

function balance(rows: z.infer<typeof tokenBalance>[] | undefined, owner: string) {
  assert(rows);
  return rows
    .filter((row) => row.mint === usdc && row.owner === owner)
    .reduce((sum, row) => sum + BigInt(row.uiTokenAmount.amount), 0n);
}

export function verifyFinalized(
  config: Settings,
  step: Movement,
  signature: string,
  result: unknown
) {
  const { slot, meta, transaction } = landed.parse(result);
  assert.equal(transaction.signatures[0], signature);
  const { accountKeys, instructions } = transaction.message;
  assert.deepEqual(
    accountKeys[0],
    { pubkey: config.source, signer: true },
    "Unexpected vault fee payer"
  );
  const system = "11111111111111111111111111111111";
  const evidence = { slot, feeLamports: meta.fee, signature };
  if (step === "sol") {
    assert(config.payment);
    const transfers = instructions.filter(
      (ix) => ix.programId === system && ix.parsed?.type === "transfer"
    );
    assert.equal(transfers.length, 1);
    assert.deepEqual(transfers[0].parsed?.info, {
      source: config.source,
      destination: config.payment.destination,
      lamports: 1_000_000,
    });
    return evidence;
  }
  const change = (owner: string) =>
    balance(meta.postTokenBalances, owner) - balance(meta.preTokenBalances, owner);
  if (step === "usdc") {
    assert(config.payment);
    assert.equal(change(config.source), -10_000n);
    assert.equal(change(config.payment.destination), 10_000n);
    return evidence;
  }
  assert(config.earn);
  assert.equal(instructions[0].programId, system);
  assert.equal(instructions[0].parsed?.type, "advanceNonce");
  const nonce = z.object({ nonceAccount: address }).parse(instructions[0].parsed.info);
  assert(
    instructions.slice(1).some((ix) => ix.programId === config.earn?.program),
    "Missing Earn program"
  );
  if (step === "deposit") assert.equal(change(config.source), -1_000_000n);
  else assert(change(config.source) > 0n, "No withdrawal proceeds in the source vault");
  return { ...evidence, ...nonce };
}
