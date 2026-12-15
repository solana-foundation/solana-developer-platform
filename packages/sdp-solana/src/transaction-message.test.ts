import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  createNoopSigner,
  getCompiledTransactionMessageDecoder,
  getTransactionSize,
  getTransactionSizeLimit,
  type Instruction,
} from "@solana/kit";
import {
  buildTransactionMessage,
  declareSignerTransactionVersion,
  transactionVersionForSigners,
} from "./transaction-message";

const FEE_PAYER = address("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
const OWNER = address("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
const LIFETIME = {
  blockhash: blockhash("11111111111111111111111111111111"),
  lastValidBlockHeight: 1n,
};

function computeBudget(tag: number, value: number | bigint, bytes: 4 | 8): Instruction {
  const data = new Uint8Array(1 + bytes);
  const view = new DataView(data.buffer);
  view.setUint8(0, tag);
  if (bytes === 4) view.setUint32(1, Number(value), true);
  else view.setBigUint64(1, BigInt(value), true);
  return { programAddress: COMPUTE_BUDGET, data };
}

const memo: Instruction = {
  programAddress: MEMO,
  accounts: [{ address: OWNER, role: AccountRole.READONLY_SIGNER }],
  data: new TextEncoder().encode("sdp"),
};

function compiledMessage(version: 0 | 1, instructions: readonly Instruction[]) {
  const message = buildTransactionMessage({
    feePayer: FEE_PAYER,
    lifetime: LIFETIME,
    instructions,
    version,
  });
  const transaction = compileTransaction(message);
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  return {
    transaction,
    message: message as typeof message & { config?: Record<string, unknown> },
    compiledVersion: compiled.version,
  };
}

describe("buildTransactionMessage", () => {
  it("builds v0 with the instructions as given by default", () => {
    const { transaction, message } = compiledMessage(0, [
      computeBudget(2, 300_000, 4),
      computeBudget(3, 1_000n, 8),
      memo,
    ]);
    assert.equal(compiledMessage(0, [memo]).compiledVersion, 0);
    assert.equal(message.instructions.length, 3);
    assert.equal(getTransactionSizeLimit(transaction), 1232);
  });

  it("moves the compute budget into v1 config at the same priority fee", () => {
    const { transaction, message } = compiledMessage(1, [
      computeBudget(2, 300_000, 4),
      computeBudget(3, 1_000n, 8),
      memo,
    ]);
    assert.equal(compiledMessage(1, [memo]).compiledVersion, 1);
    assert.equal(message.instructions.length, 1);
    assert.equal(getTransactionSizeLimit(transaction), 4096);
    assert.ok(getTransactionSize(transaction) <= 4096);
    const config = message.config;
    assert.equal(config?.computeUnitLimit, 300_000);
    // 1,000 micro-lamports × 300,000 units = 300 lamports.
    assert.equal(BigInt(config?.priorityFeeLamports as bigint), 300n);
    assert.equal(config?.loadedAccountsDataSizeLimit, 64 * 1024 * 1024);
  });

  it("gives v1 v0's default limits when the caller set none", () => {
    const { message } = compiledMessage(1, [memo, memo]);
    const config = message.config;
    assert.equal(config?.computeUnitLimit, 400_000);
    assert.equal(config?.priorityFeeLamports, undefined);
  });

  it("refuses a Compute Budget instruction it cannot read", () => {
    assert.throws(() => compiledMessage(1, [computeBudget(9, 1, 4), memo]));
  });
});

describe("transactionVersionForSigners", () => {
  it("is v1 only when every listed signer was declared at 1", () => {
    const privy = declareSignerTransactionVersion(createNoopSigner(OWNER), 1);
    const fireblocks = declareSignerTransactionVersion(createNoopSigner(FEE_PAYER), 0);
    assert.equal(transactionVersionForSigners([privy]), 1);
    assert.equal(transactionVersionForSigners([privy, fireblocks]), 0);
    assert.equal(transactionVersionForSigners([createNoopSigner(OWNER)]), 0);
  });

  it("treats an empty list as sponsor-only", () => {
    assert.equal(transactionVersionForSigners([]), 1);
  });

  it("counts a caller's wallet at the version the caller declared", () => {
    assert.equal(transactionVersionForSigners([OWNER]), 0);
    assert.equal(transactionVersionForSigners([OWNER], { callerWalletVersion: 1 }), 1);
  });
});
