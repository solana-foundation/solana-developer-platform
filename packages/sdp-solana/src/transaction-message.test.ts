import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  createNoopSigner,
  generateKeyPairSigner,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  getTransactionSize,
  getTransactionSizeLimit,
  type Instruction,
  signTransactionMessageWithSigners,
  type TransactionMessage,
  verifySignature,
} from "@solana/kit";
import {
  buildMeasuredTransactionMessage,
  buildTransactionMessage,
  buildTransactionMessageWithFeePayerSigner,
  computeBudgetFromSimulation,
  countMessageAccounts,
  declareSignerTransactionVersion,
  MAX_COMPUTE_BUDGET,
  MAX_TRANSACTION_SIZE_BYTES,
  MAX_V1_TRANSACTION_ACCOUNTS,
  measureTransactionMessage,
  releasedTransactionVersion,
  SPONSOR_TRANSACTION_VERSION,
  TRANSACTION_V1_RELEASED,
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
    message,
    compiledVersion: compiled.version,
  };
}

/** A v1 message's total priority fee; Kit 7 types its getter for version-1 messages only. */
function priorityFeeLamports(message: TransactionMessage): bigint | undefined {
  if (!("config" in message)) return undefined;
  const { config } = message;
  if (typeof config !== "object" || config === null || !("priorityFeeLamports" in config)) {
    return undefined;
  }
  const fee = config.priorityFeeLamports;
  return typeof fee === "bigint" ? fee : undefined;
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
    assert.equal(getTransactionMessageComputeUnitLimit(message), 300_000);
    // 1,000 micro-lamports × 300,000 units = 300 lamports.
    assert.equal(priorityFeeLamports(message), 300n);
    assert.equal(getTransactionMessageLoadedAccountsDataSizeLimit(message), 64 * 1024 * 1024);
  });

  it("gives v1 v0's default limits when the caller set none", () => {
    const { message } = compiledMessage(1, [memo, memo]);
    assert.equal(getTransactionMessageComputeUnitLimit(message), 400_000);
    assert.equal(priorityFeeLamports(message), undefined);
  });

  it("refuses a Compute Budget instruction it cannot read", () => {
    assert.throws(() => compiledMessage(1, [computeBudget(9, 1, 4), memo]));
  });
});

describe("MAX_TRANSACTION_SIZE_BYTES", () => {
  it("is Kit's v1 limit, the largest of any version", () => {
    assert.equal(MAX_TRANSACTION_SIZE_BYTES, 4096);
  });
});

describe("countMessageAccounts", () => {
  it("counts the fee payer and each distinct program and account once", () => {
    const { message } = compiledMessage(1, [memo, memo]);
    assert.equal(countMessageAccounts(message), 3);
  });

  it("matches the 64 accounts a v1 message can compile", () => {
    const accounts = Array.from({ length: MAX_V1_TRANSACTION_ACCOUNTS - 2 }, (_, index) => ({
      // Distinct addresses: 32 bytes, the first set to index + 1.
      address: getAddressDecoder().decode(
        Uint8Array.from({ length: 32 }, (_, at) => (at === 0 ? index + 1 : 0))
      ),
      role: AccountRole.READONLY,
    }));
    const full = buildTransactionMessage({
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions: [{ programAddress: MEMO, accounts }],
      version: 1,
    });
    assert.equal(countMessageAccounts(full), MAX_V1_TRANSACTION_ACCOUNTS);
    assert.doesNotThrow(() => compileTransaction(full));
    const over = buildTransactionMessage({
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions: [
        {
          programAddress: MEMO,
          accounts: [...accounts, { address: OWNER, role: AccountRole.READONLY }],
        },
      ],
      version: 1,
    });
    assert.equal(countMessageAccounts(over), MAX_V1_TRANSACTION_ACCOUNTS + 1);
    assert.throws(() => compileTransaction(over));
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
    assert.equal(transactionVersionForSigners([]), SPONSOR_TRANSACTION_VERSION);
  });

  it("builds v0 for providers and the sponsor until v1 is released", () => {
    assert.equal(TRANSACTION_V1_RELEASED, false);
    assert.equal(releasedTransactionVersion(1), 0);
    assert.equal(releasedTransactionVersion(0), 0);
    assert.equal(SPONSOR_TRANSACTION_VERSION, 0);
  });

  it("counts a caller's wallet at the version the caller declared", () => {
    assert.equal(transactionVersionForSigners([OWNER]), 0);
    assert.equal(transactionVersionForSigners([OWNER], { callerWalletVersion: 1 }), 1);
  });
});

describe("measured limits", () => {
  type SimulationRpc = Parameters<typeof buildMeasuredTransactionMessage>[0];
  type SimulateArguments = Parameters<SimulationRpc["simulateTransaction"]>;

  function simulatingRpc(value: {
    err: unknown;
    unitsConsumed?: bigint;
    loadedAccountsDataSize?: number;
  }): {
    calls: { transaction: SimulateArguments[0]; config: SimulateArguments[1] }[];
    rpc: SimulationRpc;
  } {
    const calls: { transaction: SimulateArguments[0]; config: SimulateArguments[1] }[] = [];
    return {
      calls,
      rpc: {
        simulateTransaction(transaction, config) {
          calls.push({ transaction, config });
          return { send: async () => ({ value }) };
        },
      },
    };
  }

  it("adds a 20% margin to what the simulation used", () => {
    assert.deepEqual(
      computeBudgetFromSimulation({ unitsConsumed: 10_000n, loadedAccountsDataSize: 100_000 }),
      { computeUnitLimit: 13_000, loadedAccountsDataSizeLimit: 136_384 }
    );
    assert.equal(computeBudgetFromSimulation({ unitsConsumed: null }), undefined);
    assert.deepEqual(computeBudgetFromSimulation({ unitsConsumed: 2_000_000n }), {
      computeUnitLimit: 1_400_000,
      loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
    });
  });

  it("simulates a v1 message once and sets its measured limits", async () => {
    const { rpc, calls } = simulatingRpc({
      err: null,
      unitsConsumed: 10_000n,
      loadedAccountsDataSize: 100_000,
    });
    const message = await buildMeasuredTransactionMessage(rpc, {
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions: [memo],
      version: 1,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.config, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    });
    assert.equal(getTransactionMessageComputeUnitLimit(message), 13_000);
    assert.equal(getTransactionMessageLoadedAccountsDataSizeLimit(message), 136_384);
  });

  it("keeps the requested priority fee through simulation and measurement", async () => {
    // 200,000 units at one lamport each, as a v0 transaction requests them.
    const instructions = [computeBudget(2, 200_000, 4), computeBudget(3, 1_000_000n, 8), memo];
    const simulated = buildTransactionMessage({
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions,
      version: 1,
      computeBudget: MAX_COMPUTE_BUDGET,
    });
    assert.equal(priorityFeeLamports(simulated), 200_000n);
    const { rpc } = simulatingRpc({ err: null, unitsConsumed: 190_000n });
    const measured = await buildMeasuredTransactionMessage(rpc, {
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions,
      version: 1,
    });
    assert.equal(getTransactionMessageComputeUnitLimit(measured), 229_000);
    assert.equal(priorityFeeLamports(measured), 200_000n);
  });

  it("keeps the defaults when the simulation fails, and never simulates v0", async () => {
    const failing = simulatingRpc({ err: { InstructionError: [0, "Custom"] } });
    const v1 = await buildMeasuredTransactionMessage(failing.rpc, {
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions: [memo],
      version: 1,
    });
    assert.equal(getTransactionMessageComputeUnitLimit(v1), 200_000);
    const quiet = simulatingRpc({ err: null, unitsConsumed: 1n });
    await buildMeasuredTransactionMessage(quiet.rpc, {
      feePayer: FEE_PAYER,
      lifetime: LIFETIME,
      instructions: [memo],
      version: 0,
    });
    assert.equal(quiet.calls.length, 0);
  });

  it("reports a successful measuring simulation, and only that", async () => {
    const input = { feePayer: FEE_PAYER, lifetime: LIFETIME, instructions: [memo] } as const;
    const ok = simulatingRpc({ err: null, unitsConsumed: 10_000n });
    assert.equal(
      (await measureTransactionMessage(ok.rpc, { ...input, version: 1 })).simulated,
      true
    );
    const failing = simulatingRpc({ err: { InstructionError: [0, "Custom"] } });
    assert.equal(
      (await measureTransactionMessage(failing.rpc, { ...input, version: 1 })).simulated,
      false
    );
    assert.equal(
      (await measureTransactionMessage(ok.rpc, { ...input, version: 0 })).simulated,
      false
    );
    assert.equal(ok.calls.length, 1);
  });

  it("throws when the RPC cannot simulate", async () => {
    const unavailable = new Error("method not found");
    await assert.rejects(
      buildMeasuredTransactionMessage(
        {
          simulateTransaction() {
            return { send: () => Promise.reject(unavailable) };
          },
        },
        { feePayer: FEE_PAYER, lifetime: LIFETIME, instructions: [memo], version: 1 }
      ),
      unavailable
    );
  });
});

describe("decoded v1 transactions", () => {
  // Kit 7.1.1 handed signBytes and verifySignature the whole backing buffer for a view at byte
  // offset zero. A decoded v1 transaction's messageBytes is one (the message comes first), so its
  // signatures were checked over the message plus the signatures. patches/@solana__codecs-core
  // backports the fix (anza-xyz/kit#1957) until SDP moves to Kit 8.
  it("verifies a signature over a v1 message decoded from its own buffer", async () => {
    const signer = await generateKeyPairSigner();
    const signed = await signTransactionMessageWithSigners(
      buildTransactionMessageWithFeePayerSigner({
        feePayer: signer,
        lifetime: LIFETIME,
        instructions: [{ programAddress: MEMO, data: new TextEncoder().encode("sdp") }],
        version: 1,
      })
    );
    const wire = new Uint8Array(getTransactionEncoder().encode(signed));
    const decoded = getTransactionDecoder().decode(new Uint8Array(wire));
    assert.equal(decoded.messageBytes.byteOffset, 0);
    assert.ok(decoded.messageBytes.byteLength < decoded.messageBytes.buffer.byteLength);
    const signature = decoded.signatures[signer.address];
    assert.ok(signature);
    assert.equal(
      await verifySignature(signer.keyPair.publicKey, signature, decoded.messageBytes),
      true
    );
  });
});
