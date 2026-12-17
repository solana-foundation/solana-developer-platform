import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { GENESIS_HASH_BY_CLUSTER } from "@sdp/types/well-known-tokens";
import {
  address,
  blockhash,
  type Commitment,
  compileTransaction,
  createTransactionMessage,
  type GetSlotApi,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  isSolanaError,
  lamports,
  pipe,
  type RequestAirdropApi,
  type Rpc,
  type Signature,
  SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signature,
} from "@solana/kit";
import { RpcUnavailableError } from "./errors";
import {
  assertManagedRpcConfigured,
  configuredManagedRpcProviders,
  createClusterHistoryRpc,
  createClusterRpc,
  createKoraUpstreamRpc,
  earnClusterEndpointUrls,
  getSignatureStatusesFromEveryEndpoint,
  POOL_WALK_TIMEOUT_MS,
  proveEarnClusterEndpoint,
} from "./factory";
import { runInClusterScope } from "./scope";
import { DEFAULT_RPC_REQUEST_TIMEOUT_MS } from "./solana";
import { type RpcTelemetryEvent, setRpcTelemetrySink } from "./telemetry";
import { FIXTURE_SIGNATURE, fetchFailedError } from "./test-fixtures";
import type { ManagedRpcEnv } from "./types";

type Answer =
  | { kind: "result" }
  | { kind: "jsonRpcError"; code: number }
  | { kind: "httpStatus"; status: number }
  | { kind: "fetchFailed" };

type GenesisAnswer = { kind: "hash"; genesisHash: string } | { kind: "fetchFailed" };

type Endpoint = { genesis: GenesisAnswer; answer: Answer };

type RpcCall = { url: string; method: string };

type JsonRpcBody = { result: unknown } | { error: { code: number; message: string } };

type StubStatus = { slot: number; confirmationStatus: Commitment };

type StatusesAnswer =
  | { contextSlot: number; statuses: ReadonlyArray<StubStatus | null> }
  | { httpStatus: number };

type StatusesCall = { url: string; params: unknown };

const SLOT = 7;

const AIRDROP_RECIPIENT = address("11111111111111111111111111111111");

/** A finalized json receipt with every field settlement requires. */
const JSON_RECEIPT = {
  slot: 7,
  blockTime: 123,
  transaction: {
    signatures: [FIXTURE_SIGNATURE],
    message: {
      accountKeys: [AIRDROP_RECIPIENT],
      instructions: [],
      recentBlockhash: AIRDROP_RECIPIENT,
    },
  },
  meta: { err: null, fee: 5_000, preBalances: [6_000], postBalances: [1_000], logMessages: [] },
};

const WIRE_TRANSACTION = getBase64EncodedWireTransaction(
  compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) =>
        setTransactionMessageFeePayer(address("11111111111111111111111111111111"), message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n },
          message
        )
    )
  )
);

const SERVES_DEVNET: Endpoint = {
  genesis: { kind: "hash", genesisHash: GENESIS_HASH_BY_CLUSTER.devnet },
  answer: { kind: "result" },
};
const SERVES_MAINNET: Endpoint = {
  genesis: { kind: "hash", genesisHash: GENESIS_HASH_BY_CLUSTER["mainnet-beta"] },
  answer: { kind: "result" },
};
const DEVNET_FETCH_FAILS: Endpoint = {
  genesis: { kind: "hash", genesisHash: GENESIS_HASH_BY_CLUSTER.devnet },
  answer: { kind: "fetchFailed" },
};
const GENESIS_PROBE_FETCH_FAILS: Endpoint = {
  genesis: { kind: "fetchFailed" },
  answer: { kind: "result" },
};

type ScopeFacts = Parameters<typeof runInClusterScope>[0];

const SANDBOX: ScopeFacts = { projectId: "proj_factory_sandbox", environment: "sandbox" };
const PRODUCTION: ScopeFacts = {
  projectId: "proj_factory_production",
  environment: "production",
};

const RPC_ENV_KEY =
  /^(?:SOLANA_RPC_[A-Z]+_(?:DEVNET|MAINNET)_API_KEY_URL|KORA_(?:DEVNET|MAINNET)_RPC_URL)$/;

const originalFetch = globalThis.fetch;

let ambientRpcEnv: NodeJS.ProcessEnv = {};

function clearRpcEnv(): void {
  for (const envKey of Object.keys(process.env)) {
    if (RPC_ENV_KEY.test(envKey)) delete process.env[envKey];
  }
}

function configurePool(pool: ManagedRpcEnv): void {
  Object.assign(process.env, pool);
}

function configureKoraUpstreams(
  upstreams: Partial<Record<"KORA_DEVNET_RPC_URL" | "KORA_MAINNET_RPC_URL", string>>
): void {
  Object.assign(process.env, upstreams);
}

function devnetJsonRpcError(code: number): Endpoint {
  return {
    genesis: { kind: "hash", genesisHash: GENESIS_HASH_BY_CLUSTER.devnet },
    answer: { kind: "jsonRpcError", code },
  };
}

function devnetHttpStatus(status: number): Endpoint {
  return {
    genesis: { kind: "hash", genesisHash: GENESIS_HASH_BY_CLUSTER.devnet },
    answer: { kind: "httpStatus", status },
  };
}

function readRequest(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) {
  assert.ok(typeof input === "string");
  assert.ok(init !== undefined && typeof init.body === "string");
  const payload: unknown = JSON.parse(init.body);
  assert.ok(
    typeof payload === "object" &&
      payload !== null &&
      "id" in payload &&
      "method" in payload &&
      "params" in payload &&
      typeof payload.method === "string"
  );
  return {
    url: input,
    id: payload.id,
    method: payload.method,
    params: payload.params,
    signal: init.signal,
  };
}

function respond(id: unknown, body: JsonRpcBody): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
}

function stubEndpoints(endpoints: Readonly<Record<string, Endpoint>>): RpcCall[] {
  const calls: RpcCall[] = [];
  globalThis.fetch = async (input, init) => {
    const request = readRequest(input, init);
    calls.push({ url: request.url, method: request.method });
    const endpoint = endpoints[request.url];
    if (request.method === "getGenesisHash") {
      if (endpoint.genesis.kind === "fetchFailed") throw fetchFailedError();
      return respond(request.id, { result: endpoint.genesis.genesisHash });
    }
    if (endpoint.answer.kind === "fetchFailed") throw fetchFailedError();
    if (endpoint.answer.kind === "httpStatus") {
      return new Response("Too Many Requests", { status: endpoint.answer.status });
    }
    if (endpoint.answer.kind === "jsonRpcError") {
      return respond(request.id, {
        error: { code: endpoint.answer.code, message: "Node cannot serve this request yet" },
      });
    }
    return respond(request.id, { result: SLOT });
  };
  return calls;
}

function stubHeldDevnetGenesisProbe(): {
  calls: RpcCall[];
  probeSignals: AbortSignal[];
  releaseProbe: () => void;
} {
  const calls: RpcCall[] = [];
  const probeSignals: AbortSignal[] = [];
  const probeReleases: Array<() => void> = [];
  const probeReleased = new Promise<void>((resolve) => {
    probeReleases.push(resolve);
  });
  globalThis.fetch = async (input, init) => {
    const request = readRequest(input, init);
    calls.push({ url: request.url, method: request.method });
    if (request.method !== "getGenesisHash") return respond(request.id, { result: SLOT });
    assert.ok(request.signal instanceof AbortSignal);
    probeSignals.push(request.signal);
    await probeReleased;
    return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
  };
  return {
    calls,
    probeSignals,
    releaseProbe: () => {
      for (const release of probeReleases) release();
    },
  };
}

function stubStalledDevnetRead(stalledUrl: string): {
  calls: RpcCall[];
  readStalled: Promise<void>;
} {
  const calls: RpcCall[] = [];
  const stallStarts: Array<() => void> = [];
  const readStalled = new Promise<void>((resolve) => {
    stallStarts.push(resolve);
  });
  globalThis.fetch = async (input, init) => {
    const request = readRequest(input, init);
    calls.push({ url: request.url, method: request.method });
    if (request.method === "getGenesisHash") {
      return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
    }
    if (request.url !== stalledUrl) return respond(request.id, { result: SLOT });
    const { signal } = request;
    assert.ok(signal instanceof AbortSignal);
    for (const markStalled of stallStarts) markStalled();
    return await new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  return { calls, readStalled };
}

function stubSignatureStatusEndpoints(
  endpoints: Readonly<Record<string, StatusesAnswer>>
): StatusesCall[] {
  const calls: StatusesCall[] = [];
  globalThis.fetch = async (input, init) => {
    const request = readRequest(input, init);
    if (request.method === "getGenesisHash") {
      return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
    }
    calls.push({ url: request.url, params: request.params });
    const answer = endpoints[request.url];
    if ("httpStatus" in answer) return new Response("Bad Request", { status: answer.httpStatus });
    const value = answer.statuses.map((status) =>
      status === null ? null : { ...status, confirmations: null, err: null }
    );
    return respond(request.id, { result: { context: { slot: answer.contextSlot }, value } });
  };
  return calls;
}

function genesisProbe(url: string): RpcCall {
  return { url, method: "getGenesisHash" };
}

function slotRead(url: string): RpcCall {
  return { url, method: "getSlot" };
}

function airdropRequest(url: string): RpcCall {
  return { url, method: "requestAirdrop" };
}

function recordTelemetry(t: TestContext): RpcTelemetryEvent[] {
  t.mock.method(performance, "now", () => 0);
  const events: RpcTelemetryEvent[] = [];
  setRpcTelemetrySink((event) => events.push(event));
  return events;
}

function attemptLine(
  fields: Pick<
    RpcTelemetryEvent,
    "provider" | "method" | "outcome" | "status_code" | "socket_retry"
  >
): RpcTelemetryEvent {
  return {
    event: "sdp_rpc_attempt",
    surface: "managed_pool",
    provider: fields.provider,
    cluster: "devnet",
    method: fields.method,
    outcome: fields.outcome,
    status_code: fields.status_code,
    duration_ms: 0,
    socket_retry: fields.socket_retry,
  };
}

function poolDecisionLine(
  event: "sdp_rpc_cooldown" | "sdp_rpc_failover",
  provider: string
): RpcTelemetryEvent {
  return { event, surface: "managed_pool", provider, cluster: "devnet", method: "getSlot" };
}

function isolateRpcEnv(): void {
  ambientRpcEnv = Object.fromEntries(
    Object.entries(process.env).filter(([envKey]) => RPC_ENV_KEY.test(envKey))
  );
  clearRpcEnv();
}

function restoreRpcEnv(): void {
  setRpcTelemetrySink(null);
  mock.timers.reset();
  globalThis.fetch = originalFetch;
  clearRpcEnv();
  Object.assign(process.env, ambientRpcEnv);
}

describe("createClusterRpc", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  it("uses a third receipt provider before a stalled read reaches the caller deadline", async () => {
    const first = "https://stall-a.example.test/";
    const second = "https://stall-b.example.test/";
    const third = "https://stall-c.example.test/";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second,
      SOLANA_RPC_QUICKNODE_DEVNET_API_KEY_URL: third,
    });
    const calls: string[] = [];
    let stall = false;
    let cancelled = false;
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash")
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      calls.push(request.url);
      if (stall && request.url === first) {
        const signal = init?.signal;
        assert.ok(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              reject(signal.reason);
            },
            { once: true }
          );
        });
      }
      return respond(request.id, { result: JSON_RECEIPT });
    };
    const rpc = runInClusterScope(SANDBOX, () =>
      createClusterRpc({ corroborateFinalizedReceipts: true, timeoutMs: 2000 })
    );
    const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(1)));
    const read = () =>
      rpc.getTransaction(sig, { commitment: "finalized", encoding: "json" }).send();
    assert.equal((await read())?.slot, 7n);
    assert.deepEqual(calls.sort(), [first, second]);
    calls.length = 0;
    stall = true;
    assert.equal((await read())?.slot, 7n);
    assert.deepEqual(calls.sort(), [first, second, third]);
    assert.equal(cancelled, true);
  });

  it("requires two independent providers to agree on a finalized receipt's balances", async () => {
    const first = "https://receipt-a.example.test/";
    const second = "https://receipt-b.example.test/";
    const third = "https://receipt-c.example.test/";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first });
    const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(1)));
    const read = () =>
      runInClusterScope(SANDBOX, () => createClusterRpc({ corroborateFinalizedReceipts: true }))
        .getTransaction(sig, { commitment: "finalized", encoding: "json" })
        .send();
    const amounts = new Map([
      [first, 1],
      [second, 2],
      [third, 1],
    ]);
    const calls: string[] = [];
    globalThis.fetch = async (input, init) => {
      const r = readRequest(input, init);
      if (r.method === "getGenesisHash")
        return respond(r.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      calls.push(r.url);
      const postBalances = [amounts.get(r.url)];
      return respond(r.id, {
        result: { ...JSON_RECEIPT, meta: { ...JSON_RECEIPT.meta, postBalances } },
      });
    };
    await assert.rejects(read(), RpcUnavailableError);
    configurePool({ SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: `${first}alias` });
    await assert.rejects(read(), RpcUnavailableError);
    assert.deepEqual(calls, []);
    configurePool({ SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second });
    await assert.rejects(read(), RpcUnavailableError);
    configurePool({ SOLANA_RPC_QUICKNODE_DEVNET_API_KEY_URL: third });
    const receipt = await read();
    assert.deepEqual(receipt?.meta?.postBalances, [1n]);
    assert.deepEqual(calls.sort(), [first, first, second, second, third].sort());
  });

  it("ignores parsed receipt display fields and corroborates balances, logs and instructions", async () => {
    const first = "https://parsed-receipt-a.example.test/";
    const second = "https://parsed-receipt-b.example.test/";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second,
    });
    const tokenAmount = { amount: "7", decimals: 6 };
    const instruction = {
      programId: AIRDROP_RECIPIENT,
      parsed: { type: "transferChecked", info: { tokenAmount } },
    };
    const balance = { accountIndex: 0, mint: AIRDROP_RECIPIENT, uiTokenAmount: tokenAmount };
    const receipt = {
      slot: 7,
      blockTime: 123,
      transaction: {
        signatures: [FIXTURE_SIGNATURE],
        message: {
          accountKeys: [{ pubkey: AIRDROP_RECIPIENT, signer: true, writable: true }],
          recentBlockhash: AIRDROP_RECIPIENT,
          instructions: [instruction],
        },
      },
      meta: {
        err: null,
        fee: 5_000,
        preBalances: [6_000],
        postBalances: [1_000],
        postTokenBalances: [balance],
        logMessages: ["settled"],
        innerInstructions: [{ index: 0, instructions: [instruction] }],
      },
    };
    const read = () =>
      runInClusterScope(SANDBOX, () => createClusterRpc({ corroborateFinalizedReceipts: true }))
        .getTransaction(FIXTURE_SIGNATURE, { commitment: "finalized", encoding: "jsonParsed" })
        .send();
    const displayedTokenAmount = { ...tokenAmount, uiAmount: 0.000007, uiAmountString: "0.000007" };
    const displayedInstruction = {
      ...instruction,
      program: "spl-token",
      stackHeight: 2,
      parsed: { ...instruction.parsed, info: { tokenAmount: displayedTokenAmount } },
    };
    let other: object = {
      ...receipt,
      transactionIndex: 3,
      meta: {
        ...receipt.meta,
        computeUnitsConsumed: 5_000,
        costUnits: 6_000,
        postTokenBalances: [{ ...balance, uiTokenAmount: displayedTokenAmount }],
        innerInstructions: [{ index: 0, instructions: [displayedInstruction] }],
      },
    };
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash")
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      return respond(request.id, { result: request.url === first ? receipt : other });
    };
    assert.equal((await read())?.slot, 7n);
    const otherInstruction = {
      ...instruction,
      parsed: { ...instruction.parsed, info: { tokenAmount: { ...tokenAmount, amount: "8" } } },
    };
    for (const change of [
      { postTokenBalances: [{ ...balance, uiTokenAmount: { ...tokenAmount, amount: "8" } }] },
      { logMessages: ["different event"] },
      { innerInstructions: [{ index: 0, instructions: [otherInstruction] }] },
    ]) {
      other = { ...receipt, meta: { ...receipt.meta, ...change } };
      await assert.rejects(read(), RpcUnavailableError);
    }
  });

  it("ignores json and base64 receipt version fields and corroborates their evidence", async () => {
    const first = "https://encoded-receipt-a.example.test/";
    const second = "https://encoded-receipt-b.example.test/";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second,
    });
    const tokenAmount = { amount: "7", decimals: 6 };
    const balance = { accountIndex: 0, mint: AIRDROP_RECIPIENT, uiTokenAmount: tokenAmount };
    const instruction = { programIdIndex: 0, accounts: [0], data: "3Bxs" };
    const meta = {
      ...JSON_RECEIPT.meta,
      logMessages: ["settled"],
      postTokenBalances: [balance],
      innerInstructions: [{ index: 0, instructions: [instruction] }],
      loadedAddresses: { writable: [], readonly: [AIRDROP_RECIPIENT] },
    };
    const json = {
      ...JSON_RECEIPT,
      transaction: {
        ...JSON_RECEIPT.transaction,
        message: { ...JSON_RECEIPT.transaction.message, instructions: [instruction] },
      },
      meta,
    };
    const base64 = { slot: 7, blockTime: 123, transaction: [WIRE_TRANSACTION, "base64"], meta };
    // A newer RPC version adds compute metrics, display amounts and stack heights.
    const versionedMeta = {
      ...meta,
      computeUnitsConsumed: 5_000,
      costUnits: 6_000,
      status: { Ok: null },
      rewards: [],
      postTokenBalances: [
        {
          ...balance,
          programId: AIRDROP_RECIPIENT,
          uiTokenAmount: { ...tokenAmount, uiAmount: 0.000007, uiAmountString: "0.000007" },
        },
      ],
      innerInstructions: [{ index: 0, instructions: [{ ...instruction, stackHeight: 2 }] }],
    };
    const changedMeta = [
      { err: "AccountNotFound" },
      { err: undefined },
      { fee: 6_000 },
      { logMessages: ["different event"] },
      { postTokenBalances: [{ ...balance, uiTokenAmount: { ...tokenAmount, amount: "8" } }] },
      { innerInstructions: [{ index: 0, instructions: [{ ...instruction, data: "3Bxt" }] }] },
      { loadedAddresses: { writable: [AIRDROP_RECIPIENT], readonly: [] } },
    ];
    let answers: Record<string, unknown> = {};
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash")
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      return respond(request.id, { result: answers[request.url] });
    };
    const rpc = () =>
      runInClusterScope(SANDBOX, () => createClusterRpc({ corroborateFinalizedReceipts: true }));
    const encodings = [
      {
        receipt: json,
        versioned: { ...json, version: "legacy", transactionIndex: 3, meta: versionedMeta },
        changedTransaction: { ...json.transaction, signatures: [`${FIXTURE_SIGNATURE}x`] },
        read: () =>
          rpc()
            .getTransaction(FIXTURE_SIGNATURE, { commitment: "finalized", encoding: "json" })
            .send(),
      },
      {
        receipt: base64,
        versioned: { ...base64, version: 0, transactionIndex: 3, meta: versionedMeta },
        changedTransaction: [`${WIRE_TRANSACTION}AA==`, "base64"],
        read: () =>
          rpc()
            .getTransaction(FIXTURE_SIGNATURE, { commitment: "finalized", encoding: "base64" })
            .send(),
      },
    ];
    for (const { receipt, versioned, changedTransaction, read } of encodings) {
      answers = { [first]: receipt, [second]: versioned };
      assert.equal((await read())?.slot, 7n);
      const changes = [
        { ...receipt, transaction: changedTransaction },
        ...changedMeta.map((change) => ({ ...receipt, meta: { ...meta, ...change } })),
      ];
      for (const change of changes) {
        answers = { [first]: receipt, [second]: change };
        await assert.rejects(read(), RpcUnavailableError);
      }
    }
  });

  it("agrees on confirmed history across finality updates and refuses a missing entry", async () => {
    const first = "https://history-a.example.test/";
    const second = "https://history-b.example.test/";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second,
    });
    const entry = { signature: FIXTURE_SIGNATURE, slot: 7, err: null, memo: null, blockTime: 123 };
    const read = () =>
      runInClusterScope(SANDBOX, () => createClusterRpc({ corroborateFinalizedReceipts: true }))
        .getSignaturesForAddress(AIRDROP_RECIPIENT, { commitment: "confirmed" })
        .send();
    let other = [{ ...entry, confirmationStatus: "finalized" }];
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash")
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      return respond(request.id, {
        result: request.url === first ? [{ ...entry, confirmationStatus: "confirmed" }] : other,
      });
    };
    assert.equal((await read())[0]?.signature, FIXTURE_SIGNATURE);
    other = [{ ...entry, confirmationStatus: "processed" }];
    await assert.rejects(read(), RpcUnavailableError);
    other = [];
    await assert.rejects(read(), RpcUnavailableError);
  });

  it("logs one attempt per request sent, each genesis probe first, around a 429's cooldown and failover", async (t) => {
    const throttled = "https://devnet-throttled.example.test/?api-key=private";
    const healthy = "https://devnet-healthy.example.test/?api-key=private";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: throttled,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [throttled]: devnetHttpStatus(429), [healthy]: SERVES_DEVNET });
    const events = recordTelemetry(t);

    assert.equal(await runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), BigInt(SLOT));

    assert.deepEqual(calls, [
      genesisProbe(throttled),
      slotRead(throttled),
      genesisProbe(healthy),
      slotRead(healthy),
    ]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed", status_code: 429 }),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_failover", "triton"),
      attemptLine({ provider: "helius", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "succeeded" }),
    ]);
  });

  it("labels each attempt with its own slot when two slots hold the same URL", async (t) => {
    const shared = "https://devnet-shared-slot.example.test/?api-key=private";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: shared,
      SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL: shared,
    });
    const calls = stubEndpoints({ [shared]: devnetHttpStatus(429) });
    const events = recordTelemetry(t);

    await assert.rejects(runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), (error) =>
      isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)
    );
    assert.deepEqual(calls, [genesisProbe(shared), slotRead(shared), slotRead(shared)]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed", status_code: 429 }),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_failover", "triton"),
      attemptLine({ provider: "default", method: "getSlot", outcome: "failed", status_code: 429 }),
      poolDecisionLine("sdp_rpc_cooldown", "default"),
    ]);
  });

  it("logs a read's dead-socket re-send as its own marked attempt", async (t) => {
    const url = "https://devnet-socket-resend.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    let socketDied = false;
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash") {
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      }
      if (socketDied) return respond(request.id, { result: SLOT });
      socketDied = true;
      throw fetchFailedError("UND_ERR_SOCKET");
    };
    const events = recordTelemetry(t);

    assert.equal(await runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), BigInt(SLOT));
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed" }),
      attemptLine({
        provider: "triton",
        method: "getSlot",
        outcome: "succeeded",
        socket_retry: true,
      }),
    ]);
  });

  it("returns an endpoint's answer and rethrows its error as-is when the telemetry sink throws", async () => {
    const url = "https://devnet-sink-throws.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    const refused = fetchFailedError();
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      if (request.method === "getGenesisHash") {
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      }
      if (request.method === "sendTransaction") throw refused;
      return respond(request.id, { result: SLOT });
    };
    setRpcTelemetrySink(() => {
      throw new Error("telemetry sink unavailable");
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    const [send] = await Promise.allSettled([
      rpc.sendTransaction(WIRE_TRANSACTION, { encoding: "base64" }).send(),
    ]);
    assert.ok(send.status === "rejected");
    assert.equal(send.reason, refused);
  });

  it("refuses to build a client outside a cluster scope", () => {
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "https://devnet-unscoped.example.test" });

    assert.throws(() => createClusterRpc(), {
      name: "SdpRpcError",
      message: "No cluster scope is open for this work",
      code: "CLUSTER_SCOPE_MISSING",
      statusCode: 500,
    });
  });

  it("sends a sandbox scope only to the devnet pool and a production scope only to mainnet", async () => {
    const devnet = "https://devnet-routing.example.test";
    const mainnet = "https://mainnet-routing.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnet,
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: mainnet,
    });
    const calls = stubEndpoints({ [devnet]: SERVES_DEVNET, [mainnet]: SERVES_MAINNET });

    assert.equal(await runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [genesisProbe(devnet), slotRead(devnet)]);

    assert.equal(
      await runInClusterScope(PRODUCTION, createClusterRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.deepEqual(calls, [
      genesisProbe(devnet),
      slotRead(devnet),
      genesisProbe(mainnet),
      slotRead(mainnet),
    ]);
  });

  it("shares one client per cluster and pool", () => {
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "https://devnet-memo.example.test",
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: "https://mainnet-memo.example.test",
    });
    const sandboxRpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(
      runInClusterScope(
        { projectId: "proj_factory_other", environment: "sandbox" },
        createClusterRpc
      ),
      sandboxRpc
    );
    assert.notEqual(runInClusterScope(PRODUCTION, createClusterRpc), sandboxRpc);
  });

  it("refuses a scope whose cluster has no configured endpoint when the client is requested", () => {
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "https://devnet-only.example.test" });

    assert.throws(() => runInClusterScope(PRODUCTION, createClusterRpc), {
      name: "RpcUnavailableError",
      message: "No RPC endpoint is configured for mainnet-beta",
      code: "RPC_UNAVAILABLE",
      statusCode: 503,
      details: { reason: "not_configured", cluster: "mainnet-beta" },
    });
  });

  it("fails a cluster mismatch over, cools it down and probes it once per cooldown", async (t) => {
    mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
    const wrongCluster = "https://devnet-mismatch-a.example.test";
    const healthy = "https://devnet-mismatch-b.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: wrongCluster,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [wrongCluster]: SERVES_MAINNET, [healthy]: SERVES_DEVNET });
    const events = recordTelemetry(t);
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    for (let request = 0; request < 3; request += 1) {
      assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    }
    assert.deepEqual(calls, [
      genesisProbe(wrongCluster),
      genesisProbe(healthy),
      slotRead(healthy),
      slotRead(healthy),
      slotRead(healthy),
    ]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "failed" }),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_failover", "triton"),
      attemptLine({ provider: "helius", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "succeeded" }),
    ]);

    const outage = stubEndpoints({ [wrongCluster]: SERVES_MAINNET, [healthy]: DEVNET_FETCH_FAILS });
    await assert.rejects(rpc.getSlot().send(), { name: "RpcUnavailableError" });
    assert.deepEqual(outage, [slotRead(healthy)]);

    mock.timers.tick(30_000);
    const afterCooldown = stubEndpoints({
      [wrongCluster]: SERVES_MAINNET,
      [healthy]: SERVES_DEVNET,
    });
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(afterCooldown, [
      genesisProbe(wrongCluster),
      genesisProbe(healthy),
      slotRead(healthy),
    ]);
  });

  it("surfaces a cluster mismatch on the last endpoint as cluster_mismatch", async () => {
    const wrongCluster = "https://devnet-mismatch-only.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: wrongCluster });
    const calls = stubEndpoints({ [wrongCluster]: SERVES_MAINNET });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    for (let request = 0; request < 2; request += 1) {
      await assert.rejects(rpc.getSlot().send(), {
        name: "RpcUnavailableError",
        message: "An RPC endpoint configured for devnet serves a different cluster",
        code: "RPC_UNAVAILABLE",
        statusCode: 503,
        details: {
          reason: "cluster_mismatch",
          cluster: "devnet",
          genesisHash: GENESIS_HASH_BY_CLUSTER["mainnet-beta"],
        },
      });
    }
    assert.deepEqual(calls, [genesisProbe(wrongCluster)]);
  });

  it("fails over a provider that refuses its key and skips it while it cools down", async () => {
    const unauthorized = "https://devnet-unauthorized.example.test";
    const healthy = "https://devnet-authorized.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: unauthorized,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({
      [unauthorized]: devnetHttpStatus(401),
      [healthy]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));

    assert.deepEqual(calls, [
      genesisProbe(unauthorized),
      slotRead(unauthorized),
      genesisProbe(healthy),
      slotRead(healthy),
      slotRead(healthy),
    ]);
  });

  it("calls a provider that refused its key once per cooldown, even with no other endpoint, logging only that call", async (t) => {
    mock.timers.enable({ apis: ["Date"], now: 3_000_000 });
    const unauthorized = "https://devnet-unauthorized-only.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: unauthorized });
    const calls = stubEndpoints({ [unauthorized]: devnetHttpStatus(401) });
    const events = recordTelemetry(t);
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    for (let request = 0; request < 3; request += 1) {
      await assert.rejects(rpc.getSlot().send(), (error: unknown) => {
        assert.ok(error instanceof RpcUnavailableError);
        assert.deepEqual(error.details, { reason: "not_configured", cluster: "devnet" });
        assert.ok(isSolanaError(error.cause, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR));
        assert.equal(error.cause.context.statusCode, 401);
        return true;
      });
    }
    assert.deepEqual(calls, [genesisProbe(unauthorized), slotRead(unauthorized)]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed", status_code: 401 }),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
    ]);

    mock.timers.tick(30_000);
    await assert.rejects(rpc.getSlot().send());
    assert.deepEqual(calls, [
      genesisProbe(unauthorized),
      slotRead(unauthorized),
      genesisProbe(unauthorized),
      slotRead(unauthorized),
    ]);
  });

  it("answers upstream_unavailable when the last endpoint refused its key after an outage", async () => {
    const down = "https://devnet-refusal-after-outage-down.example.test";
    const unauthorized = "https://devnet-refusal-after-outage-401.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: down,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: unauthorized,
    });
    stubEndpoints({ [down]: devnetHttpStatus(503), [unauthorized]: devnetHttpStatus(401) });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    await assert.rejects(rpc.getSlot().send(), {
      name: "RpcUnavailableError",
      details: { reason: "upstream_unavailable", cluster: "devnet" },
    });
  });

  it("fails a read over on -32603 without cooling the endpoint down, and returns a send's as-is", async () => {
    mock.timers.enable({ apis: ["Date"], now: 4_000_000 });
    const failing = "https://devnet-internal-error-preferred.example.test";
    const healthy = "https://devnet-internal-error-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: failing,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({
      [failing]: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR),
      [healthy]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    await assert.rejects(
      rpc.sendTransaction(WIRE_TRANSACTION, { encoding: "base64" }).send(),
      (error) => isSolanaError(error, SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR)
    );
    assert.deepEqual(calls, [
      genesisProbe(failing),
      slotRead(failing),
      genesisProbe(healthy),
      slotRead(healthy),
      { url: failing, method: "sendTransaction" },
    ]);
  });

  it("fails sendTransaction over when the provider refuses its key with 403", async () => {
    const forbidden = "https://devnet-forbidden.example.test";
    const healthy = "https://devnet-send-authorized.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: forbidden,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [forbidden]: devnetHttpStatus(403), [healthy]: SERVES_DEVNET });

    await runInClusterScope(SANDBOX, () =>
      createClusterRpc().sendTransaction(WIRE_TRANSACTION, { encoding: "base64" }).send()
    );

    assert.deepEqual(
      calls.filter((call) => call.method === "sendTransaction").map((call) => call.url),
      [forbidden, healthy]
    );
  });

  it("proves an endpoint URL configured for both clusters separately per cluster", async () => {
    const url = "https://both-clusters.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url,
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: url,
    });
    const calls = stubEndpoints({ [url]: SERVES_DEVNET });

    assert.equal(await runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), BigInt(SLOT));
    await assert.rejects(runInClusterScope(PRODUCTION, createClusterRpc).getSlot().send(), {
      name: "RpcUnavailableError",
      message: "An RPC endpoint configured for mainnet-beta serves a different cluster",
      code: "RPC_UNAVAILABLE",
      statusCode: 503,
      details: {
        reason: "cluster_mismatch",
        cluster: "mainnet-beta",
        genesisHash: GENESIS_HASH_BY_CLUSTER.devnet,
      },
    });
    assert.deepEqual(calls, [genesisProbe(url), slotRead(url), genesisProbe(url)]);
  });

  it("trusts a genesis proof for 30 seconds, then re-proves", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const url = "https://devnet-ttl.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    const calls = stubEndpoints({ [url]: SERVES_DEVNET });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    mock.timers.tick(29_999);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [genesisProbe(url), slotRead(url), slotRead(url)]);

    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [
      genesisProbe(url),
      slotRead(url),
      slotRead(url),
      genesisProbe(url),
      slotRead(url),
    ]);
  });

  it("rejects an aborted caller while the shared genesis probe is held and still answers the other caller", async (t) => {
    const url = "https://devnet-abort.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    const held = stubHeldDevnetGenesisProbe();
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);
    const caller = new AbortController();
    const callerDeadline = new Error("caller deadline passed");
    const events = recordTelemetry(t);

    const abortedOutcome = rpc
      .getSlot()
      .send({ abortSignal: caller.signal })
      .then(
        () => "answered",
        (error: unknown) => error
      );
    const read = rpc.getBlockHeight().send();
    await nextTurn();
    assert.deepEqual(held.calls, [genesisProbe(url)]);

    caller.abort(callerDeadline);

    assert.equal(
      await Promise.race([abortedOutcome, nextTurn().then(() => "still waiting on the probe")]),
      callerDeadline
    );
    assert.deepEqual(
      held.probeSignals.map((probeSignal) => probeSignal.aborted),
      [false]
    );

    held.releaseProbe();
    assert.equal(await read, BigInt(SLOT));
    assert.deepEqual(held.calls, [genesisProbe(url), { url, method: "getBlockHeight" }]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getBlockHeight", outcome: "succeeded" }),
    ]);
  });

  it("shares one genesis probe between concurrent first requests to an endpoint", async () => {
    const url = "https://devnet-shared-probe.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    const held = stubHeldDevnetGenesisProbe();
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    const slot = rpc.getSlot().send();
    await nextTurn();
    const blockHeight = rpc.getBlockHeight().send();
    await nextTurn();
    assert.deepEqual(held.calls, [genesisProbe(url)]);

    held.releaseProbe();
    assert.deepEqual(await Promise.all([slot, blockHeight]), [BigInt(SLOT), BigInt(SLOT)]);
    assert.deepEqual(held.calls, [
      genesisProbe(url),
      slotRead(url),
      { url, method: "getBlockHeight" },
    ]);
  });

  it("probes an endpoint again after its genesis probe failed transiently and answers the next read", async () => {
    const url = "https://devnet-probe-recovers.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    const endpoints = { [url]: GENESIS_PROBE_FETCH_FAILS };
    const calls = stubEndpoints(endpoints);
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    await assert.rejects(rpc.getSlot().send(), { name: "TypeError", message: "fetch failed" });
    endpoints[url] = SERVES_DEVNET;

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [genesisProbe(url), genesisProbe(url), slotRead(url)]);
  });

  it("fails over on a can't-serve-yet body and surfaces the last endpoint's as kit's error", async (t) => {
    const behind = "https://devnet-behind.example.test";
    const unhealthy = "https://devnet-unhealthy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: behind,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: unhealthy,
    });
    const calls = stubEndpoints({
      [behind]: devnetJsonRpcError(
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED
      ),
      [unhealthy]: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY),
    });
    const events = recordTelemetry(t);

    await assert.rejects(runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), (error) =>
      isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)
    );
    assert.deepEqual(calls, [
      genesisProbe(behind),
      slotRead(behind),
      genesisProbe(unhealthy),
      slotRead(unhealthy),
    ]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed" }),
      poolDecisionLine("sdp_rpc_failover", "triton"),
      attemptLine({ provider: "helius", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "failed" }),
      poolDecisionLine("sdp_rpc_cooldown", "helius"),
    ]);
  });

  it("fails over on a transport failure and skips the failed endpoint while it cools down", async () => {
    const down = "https://devnet-down.example.test";
    const healthy = "https://devnet-healthy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: down,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [down]: DEVNET_FETCH_FAILS, [healthy]: SERVES_DEVNET });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));

    assert.deepEqual(calls, [
      genesisProbe(down),
      slotRead(down),
      genesisProbe(healthy),
      slotRead(healthy),
      slotRead(healthy),
    ]);
  });

  it("keeps the attempt deadline under a caller's own abort signal and fails a stalled endpoint over", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = "https://devnet-stalled.example.test";
    const healthy = "https://devnet-after-stall.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: stalled,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const stall = stubStalledDevnetRead(stalled);
    const caller = new AbortController();
    const events = recordTelemetry(t);

    const slot = runInClusterScope(SANDBOX, createClusterRpc)
      .getSlot()
      .send({ abortSignal: caller.signal });
    await stall.readStalled;
    mock.timers.tick(DEFAULT_RPC_REQUEST_TIMEOUT_MS);

    assert.equal(await slot, BigInt(SLOT));
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "failed" }),
      poolDecisionLine("sdp_rpc_cooldown", "triton"),
      poolDecisionLine("sdp_rpc_failover", "triton"),
      attemptLine({ provider: "helius", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "helius", method: "getSlot", outcome: "succeeded" }),
    ]);
    assert.deepEqual(stall.calls, [
      genesisProbe(stalled),
      slotRead(stalled),
      genesisProbe(healthy),
      slotRead(healthy),
    ]);
  });

  it("returns to the preferred endpoint once its 30-second cooldown ends", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const preferred = "https://devnet-preferred.example.test";
    const fallback = "https://devnet-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: preferred,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: fallback,
    });
    const outageCalls = stubEndpoints({
      [preferred]: DEVNET_FETCH_FAILS,
      [fallback]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(outageCalls, [
      genesisProbe(preferred),
      slotRead(preferred),
      genesisProbe(fallback),
      slotRead(fallback),
    ]);

    const recoveredCalls = stubEndpoints({ [preferred]: SERVES_DEVNET, [fallback]: SERVES_DEVNET });
    mock.timers.tick(29_999);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(recoveredCalls, [slotRead(fallback)]);

    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(recoveredCalls, [
      slotRead(fallback),
      genesisProbe(preferred),
      slotRead(preferred),
    ]);
  });

  it("fails a read behind the caller's slot over without cooling the endpoint down", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const preferred = "https://devnet-behind-preferred.example.test";
    const fallback = "https://devnet-behind-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: preferred,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: fallback,
    });
    const behindCalls = stubEndpoints({
      [preferred]: devnetJsonRpcError(
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED
      ),
      [fallback]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(behindCalls, [
      genesisProbe(preferred),
      slotRead(preferred),
      genesisProbe(fallback),
      slotRead(fallback),
    ]);

    const caughtUpCalls = stubEndpoints({ [preferred]: SERVES_DEVNET, [fallback]: SERVES_DEVNET });
    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    await rpc.sendTransaction(WIRE_TRANSACTION, { encoding: "base64" }).send();
    assert.deepEqual(caughtUpCalls, [
      slotRead(preferred),
      { url: preferred, method: "sendTransaction" },
    ]);
  });

  for (const { refusal, slug, refusingEndpoint } of [
    {
      refusal: "a served JSON-RPC error",
      slug: "json-rpc",
      refusingEndpoint: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR),
    },
    { refusal: "HTTP 429", slug: "http-429", refusingEndpoint: devnetHttpStatus(429) },
  ]) {
    it(`fails an airdrop refused with ${refusal} over to the next faucet without cooling the endpoint down`, async () => {
      mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
      const refusing = `https://devnet-faucet-refusing-${slug}.example.test`;
      const funding = `https://devnet-faucet-funding-${slug}.example.test`;
      configurePool({
        SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: refusing,
        SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: funding,
      });
      const refusedCalls = stubEndpoints({
        [refusing]: refusingEndpoint,
        [funding]: SERVES_DEVNET,
      });
      // SAFETY: a sandbox scope resolves the devnet pool, whose nodes serve requestAirdrop; kit types
      // the pooled client as every cluster's union, mainnet's without the method.
      const rpc = runInClusterScope(SANDBOX, createClusterRpc) as Rpc<
        RequestAirdropApi & GetSlotApi
      >;

      assert.equal(
        await rpc.requestAirdrop(AIRDROP_RECIPIENT, lamports(1_000_000_000n)).send(),
        BigInt(SLOT)
      );
      assert.deepEqual(refusedCalls, [
        genesisProbe(refusing),
        airdropRequest(refusing),
        genesisProbe(funding),
        airdropRequest(funding),
      ]);

      const nextCalls = stubEndpoints({ [refusing]: SERVES_DEVNET, [funding]: SERVES_DEVNET });
      mock.timers.tick(1);
      assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
      assert.deepEqual(nextCalls, [slotRead(refusing)]);
    });
  }

  it("cools an endpoint down when it answers a read as unhealthy", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const preferred = "https://devnet-unhealthy-read-preferred.example.test";
    const fallback = "https://devnet-unhealthy-read-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: preferred,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: fallback,
    });
    const unhealthyCalls = stubEndpoints({
      [preferred]: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY),
      [fallback]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(unhealthyCalls, [
      genesisProbe(preferred),
      slotRead(preferred),
      genesisProbe(fallback),
      slotRead(fallback),
    ]);

    const recoveredCalls = stubEndpoints({ [preferred]: SERVES_DEVNET, [fallback]: SERVES_DEVNET });
    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(recoveredCalls, [slotRead(fallback)]);
  });

  it("returns an unhealthy sendTransaction answer without failing over and cools the endpoint down", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const preferred = "https://devnet-unhealthy-send-preferred.example.test";
    const fallback = "https://devnet-unhealthy-send-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: preferred,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: fallback,
    });
    const unhealthyCalls = stubEndpoints({
      [preferred]: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY),
      [fallback]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    await assert.rejects(
      rpc.sendTransaction(WIRE_TRANSACTION, { encoding: "base64" }).send(),
      (error) => isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)
    );
    assert.deepEqual(unhealthyCalls, [
      genesisProbe(preferred),
      { url: preferred, method: "sendTransaction" },
    ]);

    const recoveredCalls = stubEndpoints({ [preferred]: SERVES_DEVNET, [fallback]: SERVES_DEVNET });
    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(recoveredCalls, [genesisProbe(fallback), slotRead(fallback)]);
  });

  it("keeps the last endpoint cooling down when it answers a read as unhealthy", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const preferred = "https://devnet-last-unhealthy-preferred.example.test";
    const fallback = "https://devnet-last-unhealthy-fallback.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: preferred,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: fallback,
    });
    const outageCalls = stubEndpoints({
      [preferred]: DEVNET_FETCH_FAILS,
      [fallback]: SERVES_DEVNET,
    });
    const rpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(outageCalls, [
      genesisProbe(preferred),
      slotRead(preferred),
      genesisProbe(fallback),
      slotRead(fallback),
    ]);

    const unhealthyCalls = stubEndpoints({
      [preferred]: devnetJsonRpcError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY),
      [fallback]: devnetJsonRpcError(
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED
      ),
    });
    mock.timers.tick(29_999);
    await assert.rejects(rpc.getSlot().send(), (error) =>
      isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)
    );
    assert.deepEqual(unhealthyCalls, [slotRead(fallback), slotRead(preferred)]);

    const recoveredCalls = stubEndpoints({ [preferred]: SERVES_DEVNET, [fallback]: SERVES_DEVNET });
    mock.timers.tick(1);
    assert.equal(await rpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(recoveredCalls, [genesisProbe(fallback), slotRead(fallback)]);
  });

  it("stops failing over once the caller aborts", async (t) => {
    const stalled = "https://devnet-abandoned.example.test";
    const healthy = "https://devnet-never-asked.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: stalled,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const stall = stubStalledDevnetRead(stalled);
    const caller = new AbortController();
    const events = recordTelemetry(t);
    const callerTimeout = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError"
    );

    const slot = runInClusterScope(SANDBOX, createClusterRpc)
      .getSlot()
      .send({ abortSignal: caller.signal });
    await stall.readStalled;
    caller.abort(callerTimeout);

    await assert.rejects(slot, (error: unknown) => error === callerTimeout);
    await nextTurn();
    assert.deepEqual(stall.calls, [genesisProbe(stalled), slotRead(stalled)]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "aborted" }),
    ]);
  });

  it("never fails sendTransaction over to another endpoint", async () => {
    const down = "https://devnet-send-down.example.test";
    const healthy = "https://devnet-send-healthy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: down,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [down]: DEVNET_FETCH_FAILS, [healthy]: SERVES_DEVNET });

    await assert.rejects(
      runInClusterScope(SANDBOX, createClusterRpc)
        .sendTransaction(WIRE_TRANSACTION, { encoding: "base64" })
        .send(),
      { name: "TypeError", message: "fetch failed" }
    );
    assert.deepEqual(calls, [genesisProbe(down), { url: down, method: "sendTransaction" }]);
  });

  it("fails a cold sendTransaction over when its first endpoint's genesis probe fails transiently", async () => {
    const unproven = "https://devnet-send-unproven.example.test";
    const proven = "https://devnet-send-proven.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: unproven,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: proven,
    });
    const calls = stubEndpoints({ [unproven]: GENESIS_PROBE_FETCH_FAILS, [proven]: SERVES_DEVNET });

    await runInClusterScope(SANDBOX, createClusterRpc)
      .sendTransaction(WIRE_TRANSACTION, { encoding: "base64" })
      .send();

    assert.deepEqual(calls, [
      genesisProbe(unproven),
      genesisProbe(proven),
      { url: proven, method: "sendTransaction" },
    ]);
  });
});

describe("managed endpoint URL validation", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  const VALID_URLS: ManagedRpcEnv = {
    SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "https://sdp-1.devnet.rpcpool.com/secret",
    SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: "https://devnet.helius-rpc.com/?api-key=secret",
    SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: "https://solana-devnet.g.alchemy.com/v2/secret",
    SOLANA_RPC_QUICKNODE_DEVNET_API_KEY_URL: "https://sdp.solana-devnet.quiknode.pro/secret/",
    SOLANA_RPC_VALIDATIONCLOUD_DEVNET_API_KEY_URL:
      "https://devnet.solana.validationcloud.io/v1/secret",
    SOLANA_RPC_NODIT_DEVNET_API_KEY_URL: "https://solana-devnet.nodit.io/secret",
    SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL: "https://rpc.self-hosted.example.com",
    SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: "https://sdp-1.mainnet.rpcpool.com/secret",
    SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: "https://mainnet.helius-rpc.com/?api-key=secret",
    SOLANA_RPC_ALCHEMY_MAINNET_API_KEY_URL: "https://solana-mainnet.g.alchemy.com/v2/secret",
    SOLANA_RPC_QUICKNODE_MAINNET_API_KEY_URL: "https://sdp.solana-mainnet.quiknode.pro/secret/",
    SOLANA_RPC_VALIDATIONCLOUD_MAINNET_API_KEY_URL:
      "https://mainnet.solana.validationcloud.io/v1/secret",
    SOLANA_RPC_NODIT_MAINNET_API_KEY_URL: "https://solana-mainnet.nodit.io/secret",
    SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL: "https://api.mainnet-beta.solana.com",
  };

  it("loads every provider's own host on each cluster", () => {
    configurePool(VALID_URLS);

    assert.doesNotThrow(assertManagedRpcConfigured);
  });

  const INVALID_URLS: ReadonlyArray<[keyof ManagedRpcEnv, string]> = [
    ["SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL", "https://devnet.helius-rpc.com/?api-key=secret"],
    ["SOLANA_RPC_TRITON_MAINNET_API_KEY_URL", "https://sdp-1.devnet.rpcpool.com/secret"],
    ["SOLANA_RPC_TRITON_MAINNET_API_KEY_URL", "https://a.b.mainnet.rpcpool.com/secret"],
    ["SOLANA_RPC_QUICKNODE_MAINNET_API_KEY_URL", "https://solana-mainnet.quiknode.pro/secret"],
    ["SOLANA_RPC_ALCHEMY_MAINNET_API_KEY_URL", "https://mainnet.helius-rpc.com/?api-key=secret"],
    ["SOLANA_RPC_NODIT_MAINNET_API_KEY_URL", "http://solana-mainnet.nodit.io/secret"],
    ["SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL", "https://api.devnet.solana.com/?secret"],
    ["SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL", "https://devnet.helius-rpc.com/?api-key=secret"],
    ["SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", "http://rpc.self-hosted.example.com/secret"],
    ["SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", "secret"],
  ];

  for (const [envKey, endpointUrl] of INVALID_URLS) {
    it(`refuses ${endpointUrl.split("/")[2] ?? "a non-URL"} in ${envKey} without quoting it`, () => {
      configurePool({ ...VALID_URLS, [envKey]: endpointUrl });

      assert.throws(assertManagedRpcConfigured, (error: unknown) => {
        assert.ok(error instanceof RpcUnavailableError);
        assert.equal(error.code, "RPC_UNAVAILABLE");
        assert.equal(error.reason, "not_configured");
        assert.equal(error.details?.envKey, envKey);
        assert.ok(error.message.startsWith(`${envKey} `));
        assert.doesNotMatch(JSON.stringify([error.message, error.details]), /secret/);
        return true;
      });
    });
  }

  it("refuses a misconfigured slot before sending any request", async () => {
    configurePool({
      SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: "https://devnet.helius-rpc.com/?api-key=secret",
    });
    const calls = stubEndpoints({});

    assert.throws(() => runInClusterScope(PRODUCTION, createClusterRpc), {
      code: "RPC_UNAVAILABLE",
      reason: "not_configured",
    });
    assert.deepEqual(calls, []);
  });

  it("skips a slot that still holds the deployment's placeholder and serves from the filled ones", async () => {
    const filled = "https://devnet-filled-beside-placeholder.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "placeholder",
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: " Placeholder ",
      SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: filled,
    });
    const calls = stubEndpoints({ [filled]: SERVES_DEVNET });

    assert.deepEqual(configuredManagedRpcProviders("devnet"), ["alchemy"]);
    assert.equal(await runInClusterScope(SANDBOX, createClusterRpc).getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [genesisProbe(filled), slotRead(filled)]);
  });

  it("reads a cluster whose every slot holds the placeholder as one with no endpoint", () => {
    configurePool({
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: "placeholder",
      SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: "placeholder",
    });

    assert.deepEqual(configuredManagedRpcProviders("mainnet-beta"), []);
    assert.throws(() => runInClusterScope(PRODUCTION, createClusterRpc), {
      message: "No RPC endpoint is configured for mainnet-beta",
      details: { reason: "not_configured", cluster: "mainnet-beta" },
    });
  });

  it("accepts loopback http and reserved test hosts in any slot", () => {
    configurePool({
      SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL: "http://127.0.0.1:8899",
      SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: "https://mainnet.example.test",
    });

    assert.doesNotThrow(assertManagedRpcConfigured);
  });
});

describe("createClusterRpc with a deadline", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  it("is memoized per deadline and pool, apart from the plain client", () => {
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: "https://devnet-bounded-memo.example.test",
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: "https://mainnet-bounded-memo.example.test",
    });

    runInClusterScope(SANDBOX, () => {
      assert.equal(createClusterRpc({ timeoutMs: 2_000 }), createClusterRpc({ timeoutMs: 2_000 }));
      assert.notEqual(createClusterRpc({ timeoutMs: 2_000 }), createClusterRpc());
      assert.notEqual(
        createClusterRpc({ timeoutMs: 2_000 }),
        createClusterRpc({ timeoutMs: 3_000 })
      );
    });
    assert.notEqual(
      runInClusterScope(SANDBOX, () => createClusterRpc({ timeoutMs: 2_000 })),
      runInClusterScope(PRODUCTION, () => createClusterRpc({ timeoutMs: 2_000 }))
    );
  });

  it("shares the pool's cooldowns with the plain client", async () => {
    const down = "https://devnet-bounded-down.example.test";
    const healthy = "https://devnet-bounded-healthy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: down,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const calls = stubEndpoints({ [down]: DEVNET_FETCH_FAILS, [healthy]: SERVES_DEVNET });

    await runInClusterScope(SANDBOX, async () => {
      assert.equal(await createClusterRpc().getSlot().send(), BigInt(SLOT));
      assert.equal(await createClusterRpc({ timeoutMs: 2_000 }).getSlot().send(), BigInt(SLOT));
    });

    assert.deepEqual(calls, [
      genesisProbe(down),
      slotRead(down),
      genesisProbe(healthy),
      slotRead(healthy),
      slotRead(healthy),
    ]);
  });

  it("bounds each request end to end, failover included", async (t) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = "https://devnet-bounded-stalled.example.test";
    const healthy = "https://devnet-bounded-unreached.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: stalled,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: healthy,
    });
    const stall = stubStalledDevnetRead(stalled);
    const events = recordTelemetry(t);

    const slot = runInClusterScope(SANDBOX, () =>
      createClusterRpc({ timeoutMs: 2_000 }).getSlot().send()
    );
    await stall.readStalled;
    mock.timers.tick(2_000);

    await assert.rejects(slot, { name: "RpcTimeoutError" });
    assert.deepEqual(stall.calls, [genesisProbe(stalled), slotRead(stalled)]);
    assert.deepEqual(events, [
      attemptLine({ provider: "triton", method: "getGenesisHash", outcome: "succeeded" }),
      attemptLine({ provider: "triton", method: "getSlot", outcome: "aborted" }),
    ]);
  });

  it("bounds a whole walk across hanging endpoints by one deadline", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const first = "https://devnet-walk-hang-a.example.test";
    const second = "https://devnet-walk-hang-b.example.test";
    const third = "https://devnet-walk-hang-c.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: first,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: second,
      SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: third,
    });
    const calls: RpcCall[] = [];
    const reads: Array<() => void> = [];
    globalThis.fetch = async (input, init) => {
      const request = readRequest(input, init);
      calls.push({ url: request.url, method: request.method });
      if (request.method === "getGenesisHash") {
        return respond(request.id, { result: GENESIS_HASH_BY_CLUSTER.devnet });
      }
      const { signal } = request;
      assert.ok(signal instanceof AbortSignal);
      for (const markStarted of reads.splice(0)) markStarted();
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const readStarted = () => new Promise<void>((resolve) => reads.push(resolve));

    let started = readStarted();
    const slot = runInClusterScope(SANDBOX, createClusterRpc).getSlot().send();
    await started;
    started = readStarted();
    mock.timers.tick(DEFAULT_RPC_REQUEST_TIMEOUT_MS);
    await started;
    mock.timers.tick(POOL_WALK_TIMEOUT_MS - DEFAULT_RPC_REQUEST_TIMEOUT_MS);

    await assert.rejects(slot, { name: "RpcTimeoutError" });
    assert.deepEqual(calls, [
      genesisProbe(first),
      slotRead(first),
      genesisProbe(second),
      slotRead(second),
    ]);
  });
});

describe("Earn's URL helpers", () => {
  beforeEach(isolateRpcEnv);
  afterEach(restoreRpcEnv);

  it("list the scope's own pool, or none", () => {
    const devnet = "https://devnet-earn-pool.example.test";
    const mainnet = "https://mainnet-earn-pool.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnet });

    assert.deepEqual(
      runInClusterScope(PRODUCTION, () => earnClusterEndpointUrls("mainnet-beta")),
      []
    );

    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnet,
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: mainnet,
    });
    assert.deepEqual(
      runInClusterScope(PRODUCTION, () => earnClusterEndpointUrls("mainnet-beta")),
      [mainnet]
    );
  });

  it("refuse a provider asking for the other cluster, and work outside a scope", async () => {
    const devnet = "https://devnet-earn-scope.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnet,
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: "https://mainnet-earn-scope.example.test",
    });
    const calls = stubEndpoints({ [devnet]: SERVES_DEVNET });

    assert.throws(() => runInClusterScope(SANDBOX, () => earnClusterEndpointUrls("mainnet-beta")), {
      name: "SdpRpcError",
      code: "CLUSTER_SCOPE_CONFLICT",
      details: { openCluster: "devnet", requestedCluster: "mainnet-beta" },
    });
    await assert.rejects(
      runInClusterScope(PRODUCTION, () => proveEarnClusterEndpoint("devnet", devnet)),
      { name: "SdpRpcError", code: "CLUSTER_SCOPE_CONFLICT" }
    );
    assert.throws(() => earnClusterEndpointUrls("devnet"), {
      name: "SdpRpcError",
      code: "CLUSTER_SCOPE_MISSING",
    });
    await assert.rejects(proveEarnClusterEndpoint("devnet", devnet), {
      name: "SdpRpcError",
      code: "CLUSTER_SCOPE_MISSING",
    });
    assert.deepEqual(calls, []);
  });

  it("prove a pool endpoint with the pool's own genesis proof, both ways", async () => {
    const provedFirst = "https://devnet-earn-proved-first.example.test";
    const readFirst = "https://devnet-earn-read-first.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: provedFirst });
    const calls = stubEndpoints({ [provedFirst]: SERVES_DEVNET, [readFirst]: SERVES_DEVNET });

    await runInClusterScope(SANDBOX, async () => {
      await proveEarnClusterEndpoint("devnet", provedFirst);
      assert.equal(await createClusterRpc().getSlot().send(), BigInt(SLOT));
    });
    assert.deepEqual(calls, [genesisProbe(provedFirst), slotRead(provedFirst)]);

    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: readFirst });
    calls.length = 0;
    await runInClusterScope(SANDBOX, async () => {
      assert.equal(await createClusterRpc().getSlot().send(), BigInt(SLOT));
      await proveEarnClusterEndpoint("devnet", readFirst);
    });
    assert.deepEqual(calls, [genesisProbe(readFirst), slotRead(readFirst)]);
  });

  it("refuse to prove a URL outside the scope's pool, or one serving another cluster", async () => {
    const pooled = "https://devnet-earn-mismatch.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: pooled });
    const calls = stubEndpoints({ [pooled]: SERVES_MAINNET });

    await runInClusterScope(SANDBOX, async () => {
      await assert.rejects(
        proveEarnClusterEndpoint("devnet", "https://devnet-earn-stranger.example.test"),
        { name: "RpcUnavailableError", code: "RPC_UNAVAILABLE" }
      );
      assert.deepEqual(calls, []);
      await assert.rejects(proveEarnClusterEndpoint("devnet", pooled), {
        name: "RpcUnavailableError",
        code: "RPC_UNAVAILABLE",
        reason: "cluster_mismatch",
      });
    });
    assert.deepEqual(calls, [genesisProbe(pooled)]);
  });
});

describe("createClusterHistoryRpc", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  it("tries the scope's own cluster Helius endpoint first, on a client apart from the plain pool", async () => {
    const devnetTriton = "https://devnet-history-triton.example.test";
    const devnetHelius = "https://devnet-history-helius.example.test";
    const devnetAlchemy = "https://devnet-history-alchemy.example.test";
    const mainnetTriton = "https://mainnet-history-triton.example.test";
    const mainnetHelius = "https://mainnet-history-helius.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnetTriton,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: devnetHelius,
      SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: devnetAlchemy,
      SOLANA_RPC_TRITON_MAINNET_API_KEY_URL: mainnetTriton,
      SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: mainnetHelius,
    });
    const calls = stubEndpoints({
      [devnetTriton]: SERVES_DEVNET,
      [devnetHelius]: SERVES_DEVNET,
      [devnetAlchemy]: SERVES_DEVNET,
      [mainnetTriton]: SERVES_MAINNET,
      [mainnetHelius]: SERVES_MAINNET,
    });
    const sandboxHistoryRpc = runInClusterScope(SANDBOX, createClusterHistoryRpc);
    const sandboxRpc = runInClusterScope(SANDBOX, createClusterRpc);

    assert.notEqual(sandboxHistoryRpc, sandboxRpc);
    assert.equal(
      runInClusterScope(
        { projectId: "proj_factory_other", environment: "sandbox" },
        createClusterHistoryRpc
      ),
      sandboxHistoryRpc
    );

    assert.equal(await sandboxHistoryRpc.getSlot().send(), BigInt(SLOT));
    assert.equal(await sandboxRpc.getSlot().send(), BigInt(SLOT));
    assert.equal(
      await runInClusterScope(PRODUCTION, createClusterHistoryRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.deepEqual(calls, [
      genesisProbe(devnetHelius),
      slotRead(devnetHelius),
      genesisProbe(devnetTriton),
      slotRead(devnetTriton),
      genesisProbe(mainnetHelius),
      slotRead(mainnetHelius),
    ]);
  });

  it("is the plain pool when the scope's Helius slot holds the placeholder", async () => {
    const devnetTriton = "https://devnet-placeholder-helius-triton.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnetTriton,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: "placeholder",
    });
    const calls = stubEndpoints({ [devnetTriton]: SERVES_DEVNET });

    assert.equal(
      await runInClusterScope(SANDBOX, createClusterHistoryRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.deepEqual(calls, [genesisProbe(devnetTriton), slotRead(devnetTriton)]);
  });

  it("is the plain pool when the scope's cluster has no Helius endpoint, whatever another cluster has", async () => {
    const devnetTriton = "https://devnet-no-helius-triton.example.test";
    const devnetAlchemy = "https://devnet-no-helius-alchemy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: devnetTriton,
      SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: devnetAlchemy,
      SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL: "https://mainnet-only-helius.example.test",
    });
    const calls = stubEndpoints({
      [devnetTriton]: SERVES_DEVNET,
      [devnetAlchemy]: SERVES_DEVNET,
    });
    const historyRpc = runInClusterScope(SANDBOX, createClusterHistoryRpc);

    assert.equal(historyRpc, runInClusterScope(SANDBOX, createClusterRpc));
    assert.equal(await historyRpc.getSlot().send(), BigInt(SLOT));
    assert.deepEqual(calls, [genesisProbe(devnetTriton), slotRead(devnetTriton)]);
  });

  it("fails over from Helius to the rest of the pool without retrying Helius under another provider's key", async () => {
    const helius = "https://devnet-history-down-helius.example.test";
    const alchemy = "https://devnet-history-up-alchemy.example.test";
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: helius,
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: helius,
      SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL: alchemy,
    });
    const calls = stubEndpoints({ [helius]: DEVNET_FETCH_FAILS, [alchemy]: SERVES_DEVNET });

    assert.equal(
      await runInClusterScope(SANDBOX, createClusterHistoryRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.deepEqual(calls, [
      genesisProbe(helius),
      slotRead(helius),
      genesisProbe(alchemy),
      slotRead(alchemy),
    ]);
  });
});

describe("getSignatureStatusesFromEveryEndpoint", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  const floorSlot = 500;
  const firstSignature = signature(getBase58Decoder().decode(new Uint8Array(64).fill(1)));
  const secondSignature = signature(getBase58Decoder().decode(new Uint8Array(64).fill(2)));

  async function readFromTwoEndpoints(
    slug: string,
    answers: readonly [StatusesAnswer, StatusesAnswer],
    signatures: Signature[]
  ) {
    const endpointUrls = [
      `https://devnet-every-${slug}-triton.example.test`,
      `https://devnet-every-${slug}-helius.example.test`,
    ];
    configurePool({
      SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: endpointUrls[0],
      SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL: endpointUrls[1],
    });
    const calls = stubSignatureStatusEndpoints({
      [endpointUrls[0]]: answers[0],
      [endpointUrls[1]]: answers[1],
    });
    const reads = await runInClusterScope(SANDBOX, () =>
      getSignatureStatusesFromEveryEndpoint(signatures, {
        minContextSlot: BigInt(floorSlot),
        commitment: "finalized",
      })
    );
    return { endpointUrls, calls, reads };
  }

  function found(slot: number, confirmationStatus: Commitment) {
    return {
      kind: "found",
      status: { slot: BigInt(slot), confirmations: null, confirmationStatus, err: null },
    };
  }

  it("finds each signature on whichever endpoint has it, reading every endpoint's history at the floor", async () => {
    const { endpointUrls, calls, reads } = await readFromTwoEndpoints(
      "crossed",
      [
        { contextSlot: floorSlot, statuses: [null, { slot: 42, confirmationStatus: "finalized" }] },
        { contextSlot: floorSlot, statuses: [{ slot: 41, confirmationStatus: "finalized" }, null] },
      ],
      [firstSignature, secondSignature]
    );

    assert.deepEqual(reads, [found(41, "finalized"), found(42, "finalized")]);
    assert.deepEqual(
      endpointUrls.map((url) => calls.filter((call) => call.url === url)),
      endpointUrls.map((url) => [
        {
          url,
          params: [
            [firstSignature, secondSignature],
            { searchTransactionHistory: true, minContextSlot: floorSlot, commitment: "finalized" },
          ],
        },
      ])
    );
  });

  it("is absent only when every endpoint answers at the floor without it", async () => {
    const { reads } = await readFromTwoEndpoints(
      "absent",
      [
        { contextSlot: floorSlot, statuses: [null] },
        { contextSlot: floorSlot, statuses: [null] },
      ],
      [firstSignature]
    );

    assert.deepEqual(reads, [{ kind: "absent", answeringEndpointCount: 2 }]);
  });

  for (const alias of ["", "/", "/#other-slot"]) {
    it(`counts and reads equivalent endpoint URLs only once (alias=${alias})`, async () => {
      const endpointUrl = "https://devnet-every-duplicate.example.test";
      configurePool({
        SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: endpointUrl,
        SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL: `${endpointUrl}${alias}`,
      });
      const calls = stubSignatureStatusEndpoints({
        [endpointUrl]: { contextSlot: floorSlot, statuses: [null] },
      });
      const reads = await runInClusterScope(SANDBOX, () =>
        getSignatureStatusesFromEveryEndpoint([firstSignature], {
          minContextSlot: BigInt(floorSlot),
          commitment: "finalized",
        })
      );

      assert.deepEqual(reads, [{ kind: "absent", answeringEndpointCount: 1 }]);
      assert.equal(calls.length, 1);
    });
  }

  it("is unresolved as node_behind_floor when one endpoint has none and another answers below the floor", async () => {
    const { reads } = await readFromTwoEndpoints(
      "unresolved",
      [
        { contextSlot: floorSlot, statuses: [null] },
        { contextSlot: floorSlot - 1, statuses: [null] },
      ],
      [firstSignature]
    );

    assert.deepEqual(reads, [
      {
        kind: "unresolved",
        failures: [{ reason: "node_behind_floor", contextSlot: BigInt(floorSlot - 1) }],
      },
    ]);
  });

  it("is unresolved as history_unavailable, naming the error, when an endpoint fails for another reason", async () => {
    const { reads } = await readFromTwoEndpoints(
      "history-unavailable",
      [{ contextSlot: floorSlot, statuses: [null] }, { httpStatus: 400 }],
      [firstSignature]
    );

    assert.partialDeepStrictEqual(reads, [
      {
        kind: "unresolved",
        failures: [{ reason: "history_unavailable", errorName: "SolanaError" }],
      },
    ]);
  });

  it("finds a status one endpoint has while another fails", async () => {
    const { reads } = await readFromTwoEndpoints(
      "found-despite-failure",
      [
        { contextSlot: floorSlot, statuses: [{ slot: 41, confirmationStatus: "finalized" }] },
        { contextSlot: floorSlot - 1, statuses: [null] },
      ],
      [firstSignature]
    );

    assert.deepEqual(reads, [found(41, "finalized")]);
  });

  it("takes the most confirmed status whichever endpoint answered it", async () => {
    const { reads } = await readFromTwoEndpoints(
      "most-confirmed",
      [
        {
          contextSlot: floorSlot,
          statuses: [
            { slot: 40, confirmationStatus: "processed" },
            { slot: 43, confirmationStatus: "finalized" },
          ],
        },
        {
          contextSlot: floorSlot,
          statuses: [
            { slot: 41, confirmationStatus: "confirmed" },
            { slot: 44, confirmationStatus: "confirmed" },
          ],
        },
      ],
      [firstSignature, secondSignature]
    );

    assert.deepEqual(reads, [found(41, "confirmed"), found(43, "finalized")]);
  });
});

describe("createKoraUpstreamRpc", () => {
  beforeEach(isolateRpcEnv);

  afterEach(restoreRpcEnv);

  it("sends a sandbox scope only to the devnet Kora upstream and a production scope only to mainnet's", async (t) => {
    const devnet = "https://kora-devnet-upstream.example.test";
    const mainnet = "https://kora-mainnet-upstream.example.test";
    configureKoraUpstreams({ KORA_DEVNET_RPC_URL: devnet, KORA_MAINNET_RPC_URL: mainnet });
    const calls = stubEndpoints({ [devnet]: SERVES_DEVNET, [mainnet]: SERVES_MAINNET });
    const events = recordTelemetry(t);

    assert.equal(
      await runInClusterScope(SANDBOX, createKoraUpstreamRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.equal(
      await runInClusterScope(PRODUCTION, createKoraUpstreamRpc).getSlot().send(),
      BigInt(SLOT)
    );
    assert.deepEqual(calls, [
      genesisProbe(devnet),
      slotRead(devnet),
      genesisProbe(mainnet),
      slotRead(mainnet),
    ]);
    assert.deepEqual(
      events.map(({ provider, cluster, method }) => [provider, cluster, method]),
      [
        ["kora-upstream", "devnet", "getGenesisHash"],
        ["kora-upstream", "devnet", "getSlot"],
        ["kora-upstream", "mainnet-beta", "getGenesisHash"],
        ["kora-upstream", "mainnet-beta", "getSlot"],
      ]
    );
  });

  it("refuses a scope whose cluster's Kora upstream URL is blank or unset", () => {
    configureKoraUpstreams({ KORA_DEVNET_RPC_URL: "  " });

    assert.throws(() => runInClusterScope(SANDBOX, createKoraUpstreamRpc), {
      name: "RpcUnavailableError",
      message: "No Kora upstream RPC is configured for devnet: set KORA_DEVNET_RPC_URL",
      code: "RPC_UNAVAILABLE",
      statusCode: 503,
      details: { reason: "not_configured", cluster: "devnet" },
    });
    assert.throws(() => runInClusterScope(PRODUCTION, createKoraUpstreamRpc), {
      name: "RpcUnavailableError",
      message: "No Kora upstream RPC is configured for mainnet-beta: set KORA_MAINNET_RPC_URL",
      code: "RPC_UNAVAILABLE",
      statusCode: 503,
      details: { reason: "not_configured", cluster: "mainnet-beta" },
    });
  });

  it("refuses to build a client outside a cluster scope", () => {
    configureKoraUpstreams({ KORA_DEVNET_RPC_URL: "https://kora-unscoped.example.test" });

    assert.throws(() => createKoraUpstreamRpc(), {
      name: "SdpRpcError",
      message: "No cluster scope is open for this work",
      code: "CLUSTER_SCOPE_MISSING",
      statusCode: 500,
    });
  });

  it("shares one client per cluster and URL, apart from a pool client on the same URL", () => {
    const url = "https://kora-shared-with-pool.example.test";
    configurePool({ SOLANA_RPC_TRITON_DEVNET_API_KEY_URL: url });
    configureKoraUpstreams({ KORA_DEVNET_RPC_URL: url });
    const koraRpc = runInClusterScope(SANDBOX, createKoraUpstreamRpc);

    assert.equal(
      runInClusterScope(
        { projectId: "proj_factory_other", environment: "sandbox" },
        createKoraUpstreamRpc
      ),
      koraRpc
    );
    assert.notEqual(runInClusterScope(SANDBOX, createClusterRpc), koraRpc);
  });
});
