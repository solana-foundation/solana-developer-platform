/**
 * Solana RPC Service
 *
 * Provides RPC client creation and transaction submission utilities
 * using the modern @solana/kit.
 */

import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import {
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Commitment,
  commitmentComparator,
  createDefaultRpcTransport,
  type createSolanaRpc,
  createSolanaRpcFromTransport,
  fetchEncodedAccount,
  getBase64Decoder,
  getTransactionDecoder,
  type RpcTransport,
  type Signature,
  type Slot,
  type TransactionError,
  type TransactionMessageBytesBase64,
} from "@solana/kit";
import { z } from "zod";
import {
  MinContextSlotNotReachedError,
  RpcTimeoutError,
  solanaRpcError,
  TransactionSignatureMismatchError,
} from "./errors";
import { currentClusterScope } from "./scope";
import { withReadSocketRetry } from "./socket-retry";
import { markRpcAttemptDeadline } from "./telemetry";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "./transaction-version";
import { isTransientRpcError, withTransientRpcRetry } from "./transient";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

export interface BlockhashWithExpiry {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

export interface TransactionConfirmation {
  signature: Signature;
  slot: bigint;
  confirmationStatus: Commitment;
  err: unknown | null;
}

export interface SimulationResult {
  success: boolean;
  logs: string[];
  unitsConsumed: bigint | null;
  error: string | null;
}

/** Request headers kit's HTTP transport accepts; it rejects forbidden ones at runtime too. */
export type RpcRequestHeaders = NonNullable<
  Parameters<typeof createDefaultRpcTransport>[0]["headers"]
>;

export interface RpcClientOptions {
  headers?: RpcRequestHeaders;
  /**
   * Per-request transport deadline. A stalled HTTP request (socket open, no
   * response) rejects after this long instead of hanging the caller forever.
   * Callers that pass their own `abortSignal` to `.send()` keep full control.
   */
  requestTimeoutMs?: number;
  /** Optional caller-owned transport middleware. */
  wrapTransport?: (transport: RpcTransport) => RpcTransport;
}

export const DEFAULT_RPC_REQUEST_TIMEOUT_MS = 30_000;

// Type for RPC client
export type SolanaRpc = ReturnType<typeof createSolanaRpc>;

// ═══════════════════════════════════════════════════════════════════════════
// RPC Client Factory
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Wrap a transport so every request carries a deadline. Without one, a stalled
 * HTTP request (socket open, server never responds) hangs the awaiting caller
 * indefinitely — deadlines like `confirmTransaction`'s `timeoutMs` are only
 * checked between polls, so a single hung fetch defeats them.
 */
export function withRequestTimeout(transport: RpcTransport, timeoutMs: number): RpcTransport {
  return async <TResponse>(config: Parameters<RpcTransport>[0]) => {
    if (config.signal) {
      // The caller manages cancellation; don't override it.
      return await transport<TResponse>(config);
    }
    // AbortController + setTimeout (not AbortSignal.timeout) so the timer is
    // cleared on settle and behaves consistently in Node and test environments.
    const controller = new AbortController();
    markRpcAttemptDeadline(controller.signal);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await transport<TResponse>({ ...config, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new RpcTimeoutError(timeoutMs);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * A client for an explicit endpoint in integration tests. Cluster RPC goes through `createClusterRpc()` from `@sdp/rpc/factory`.
 *
 * @param endpointUrl - The complete endpoint URL.
 * @param options - Transport behaviour for the endpoint.
 * @param options.headers - Headers sent with every request.
 * @param options.requestTimeoutMs - Per-request deadline; defaults to `DEFAULT_RPC_REQUEST_TIMEOUT_MS`.
 * @param options.wrapTransport - Caller-owned middleware applied below the deadline.
 * @returns The endpoint's RPC client.
 */
export function createRpc(endpointUrl: string, options?: RpcClientOptions): SolanaRpc {
  const transport = withReadSocketRetry(
    options?.headers && Object.keys(options.headers).length > 0
      ? createDefaultRpcTransport({ headers: options.headers, url: endpointUrl })
      : createDefaultRpcTransport({ url: endpointUrl })
  );
  return createRpcFromTransport(transport, options);
}

/** Build the standard SDP Solana client around a caller-owned egress transport. */
export function createRpcFromTransport(
  transport: RpcTransport,
  options: Pick<RpcClientOptions, "requestTimeoutMs" | "wrapTransport"> = {}
): SolanaRpc {
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_RPC_REQUEST_TIMEOUT_MS;
  return createSolanaRpcFromTransport(
    withRequestTimeout(options.wrapTransport?.(transport) ?? transport, timeoutMs)
  );
}

export type SolanaRpcSdkBridge<TSdkRpc> = SolanaRpc & TSdkRpc;

/**
 * Hand an SDP client to Mosaic SDK code, the one place its RPC type is bridged.
 *
 * @param rpc - The client to hand over.
 * @returns The same client, typed for the SDK.
 */
export function toSdkRpc<TSdkRpc>(rpc: SolanaRpc): SolanaRpcSdkBridge<TSdkRpc> {
  // SAFETY: Mosaic SDK publishes Solana Kit v5 RPC types; the runtime client shape is identical.
  return rpc as unknown as SolanaRpcSdkBridge<TSdkRpc>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Blockhash Operations
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Get a recent blockhash for transaction construction.
 *
 * @param rpc - The Solana RPC to ask.
 * @param commitment - The commitment whose bank supplies the blockhash.
 * @param minContextSlot - The lowest slot the answering node may be at; a node behind it errors
 * instead of answering.
 * @returns The latest blockhash and its last valid block height.
 * @throws MinContextSlotNotReachedError when the response comes from a slot below
 * `minContextSlot`, so an upstream that ignores the option cannot answer stale.
 */
export async function getRecentBlockhash(
  rpc: SolanaRpc,
  commitment: Commitment = "confirmed",
  minContextSlot?: Slot
): Promise<BlockhashWithExpiry> {
  const response = await rpc.getLatestBlockhash({ commitment, minContextSlot }).send();
  if (minContextSlot !== undefined && response.context.slot < minContextSlot) {
    throw new MinContextSlotNotReachedError(response.context.slot, minContextSlot);
  }

  return {
    blockhash: response.value.blockhash,
    lastValidBlockHeight: response.value.lastValidBlockHeight,
  };
}

/**
 * The chain's block height and slot as of the highest bank at a commitment, read together from
 * one bank so a follow-up read can demand a node at least that current (`minContextSlot`).
 *
 * @param rpc - The Solana RPC to ask.
 * @param commitment - The commitment whose bank answers.
 * @returns The bank's block height and absolute slot.
 */
export async function getChainHeight(rpc: SolanaRpc, commitment: Commitment): Promise<ChainHeight> {
  const epochInfo = await rpc.getEpochInfo({ commitment }).send();

  return { blockHeight: epochInfo.blockHeight, absoluteSlot: epochInfo.absoluteSlot };
}

/** A bank's block height and the absolute slot it was read at (`getChainHeight`). */
export interface ChainHeight {
  blockHeight: bigint;
  absoluteSlot: Slot;
}

/**
 * Estimate only the Solana network fee from the exact compiled message.
 *
 * @param rpc - The Solana RPC to ask.
 * @param transaction - The wire transaction to price.
 * @param commitment - The commitment whose bank prices the message.
 * @returns The fee in lamports and the slot of the bank that priced it.
 * @throws SdpRpcError `SOLANA_RPC_ERROR` when the bank cannot price the message (its blockhash is
 * unknown there).
 */
export async function getTransactionNetworkFee(
  rpc: SolanaRpc,
  transaction: Uint8Array,
  commitment: Commitment
): Promise<{ fee: bigint; contextSlot: Slot }> {
  const { messageBytes } = getTransactionDecoder().decode(transaction);
  const message = getBase64Decoder().decode(messageBytes) as TransactionMessageBytesBase64;
  const response = await rpc.getFeeForMessage(message, { commitment }).send();
  if (response.value === null) {
    throw solanaRpcError("Solana RPC could not price the transaction message");
  }
  return { fee: response.value, contextSlot: response.context.slot };
}

// ═══════════════════════════════════════════════════════════════════════════
// Transaction Submission
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The wire transaction's bytes as base64, verbatim.
 *
 * @param transactionBytes - The wire transaction.
 * @returns The base64 wire transaction.
 */
function wireTransactionBase64(transactionBytes: Uint8Array): Base64EncodedWireTransaction {
  // NOTE: kit 7.1.1's base64 decoder encodes the whole backing ArrayBuffer of an offset-zero view
  // (fixed upstream in kit#1957), so a transaction built inside a larger buffer would be sent with
  // its slack. `new Uint8Array(view)` copies it to an exact-size buffer (`.slice()` would not: on
  // a Node `Buffer` it returns a view). Drop the copy once the installed kit includes kit#1957.
  return getBase64Decoder().decode(
    new Uint8Array(transactionBytes)
  ) as Base64EncodedWireTransaction;
}

/**
 * Send a signed transaction and return the signature
 */
export async function sendTransaction(
  rpc: SolanaRpc,
  signedTransaction: Uint8Array,
  options?: {
    skipPreflight?: boolean;
    maxRetries?: bigint;
  }
): Promise<Signature> {
  const encodedTx = wireTransactionBase64(signedTransaction);

  const signature = await rpc
    .sendTransaction(encodedTx, {
      skipPreflight: options?.skipPreflight ?? false,
      encoding: "base64",
      maxRetries: options?.maxRetries,
    })
    .send();

  return signature;
}

/**
 * One signature-status poll that tolerates transient RPC failures: a stalled
 * or timed-out request returns `null` ("not yet confirmed") so the caller's
 * confirmation budget — not a single poll — decides the outcome.
 * Non-transient errors propagate immediately.
 */
async function getSignatureStatusOrNull(rpc: SolanaRpc, signature: Signature) {
  try {
    const [status] = (await rpc.getSignatureStatuses([signature]).send()).value;
    return status
      ? { ...status, err: status.err === null ? null : numericTransactionError(status.err) }
      : status;
  } catch (error) {
    if (isTransientRpcError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Send a signed transaction and wait for confirmation
 */
export async function sendAndConfirmTransaction(
  rpc: SolanaRpc,
  signedTransaction: Uint8Array,
  options?: {
    commitment?: Commitment;
    skipPreflight?: boolean;
    maxRetries?: bigint;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }
): Promise<TransactionConfirmation> {
  const signature = await sendTransaction(rpc, signedTransaction, {
    skipPreflight: options?.skipPreflight,
    maxRetries: options?.maxRetries,
  });

  return confirmTransaction(rpc, signature, options);
}

export type ConfirmTransactionOptions = {
  commitment?: Commitment;
  timeoutMs?: number;
  pollIntervalMs?: number;
};

/**
 * Confirm an already-sent transaction
 */
export async function confirmTransaction(
  rpc: SolanaRpc,
  signature: Signature,
  options?: ConfirmTransactionOptions
): Promise<TransactionConfirmation> {
  const commitment = options?.commitment ?? "confirmed";
  const timeoutMs = options?.timeoutMs ?? 60000;
  const pollIntervalMs = options?.pollIntervalMs ?? 1000;
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const result = await getSignatureStatusOrNull(rpc, signature);

    if (result) {
      // An error short of the commitment is not terminal: it may be from a fork
      // the cluster drops, and the same transaction can still land (APE SOLA9-708).
      const isConfirmed =
        result.confirmationStatus !== null &&
        commitmentComparator(result.confirmationStatus, commitment) >= 0;

      if (isConfirmed) {
        return {
          signature,
          slot: result.slot,
          confirmationStatus: result.confirmationStatus ?? commitment,
          err: result.err,
        };
      }
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw solanaRpcError(`Transaction ${signature} confirmation timed out after ${timeoutMs}ms`);
}

// ═══════════════════════════════════════════════════════════════════════════
// Transaction Simulation
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Simulate a transaction without submitting
 */
export async function simulateTransaction(
  rpc: SolanaRpc,
  transaction: Uint8Array,
  options?: {
    commitment?: Commitment;
  }
): Promise<SimulationResult> {
  const encodedTx = wireTransactionBase64(transaction);

  const response = await rpc
    .simulateTransaction(encodedTx, {
      encoding: "base64" as const,
      commitment: options?.commitment ?? "confirmed",
      sigVerify: false as const,
    })
    .send();

  const result = response.value;

  const serializeError = (value: unknown) =>
    JSON.stringify(value, (_key, val) => (typeof val === "bigint" ? val.toString() : val));

  return {
    success: result.err === null,
    logs: result.logs ?? [],
    unitsConsumed: result.unitsConsumed ?? null,
    error: result.err ? serializeError(result.err) : null,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Account Operations
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Get account info for an address
 */
export async function getAccountInfo(
  rpc: SolanaRpc,
  address: Address,
  commitment: Commitment = "confirmed"
) {
  const response = await rpc
    .getAccountInfo(address, {
      encoding: "base64",
      commitment,
    })
    .send();

  return response.value;
}

/** The most addresses one `getMultipleAccounts` call accepts. */
export const GET_MULTIPLE_ACCOUNTS_LIMIT = 100;

/**
 * Lamports held by each address, in the order asked, from one `getMultipleAccounts`
 * call. An address with no account holds 0. Account data is sliced to nothing, since
 * only the balance is read.
 *
 * @throws When asked for more than {@link GET_MULTIPLE_ACCOUNTS_LIMIT} addresses (the
 *   caller chunks, so it decides what one failed chunk costs), or when the RPC answers
 *   for a different number of addresses than it was asked about.
 */
export async function getMultipleAccountsLamports(
  rpc: SolanaRpc,
  addresses: readonly Address[],
  commitment: Commitment = "confirmed"
): Promise<bigint[]> {
  if (addresses.length > GET_MULTIPLE_ACCOUNTS_LIMIT) {
    throw new RangeError(
      `getMultipleAccounts accepts at most ${GET_MULTIPLE_ACCOUNTS_LIMIT} addresses, got ${addresses.length}`
    );
  }
  if (addresses.length === 0) {
    return [];
  }

  const response = await rpc
    .getMultipleAccounts(addresses, {
      encoding: "base64",
      commitment,
      dataSlice: { offset: 0, length: 0 },
    })
    .send();
  // A short answer would shift every balance onto the wrong address.
  if (response.value.length !== addresses.length) {
    throw new Error(
      `getMultipleAccounts returned ${response.value.length} accounts for ${addresses.length} addresses`
    );
  }
  return response.value.map((account) => (account === null ? 0n : account.lamports));
}

/**
 * Check if an account exists
 */
export async function accountExists(
  rpc: SolanaRpc,
  address: Address,
  commitment: Commitment = "confirmed"
): Promise<boolean> {
  const account = await fetchEncodedAccount(rpc, address, { commitment });
  return account.exists;
}

/**
 * Get minimum rent-exempt balance for an account of given size
 */
export async function getMinimumBalanceForRentExemption(
  rpc: SolanaRpc,
  dataSize: number
): Promise<bigint> {
  const response = await rpc.getMinimumBalanceForRentExemption(BigInt(dataSize)).send();

  return response;
}

// ═══════════════════════════════════════════════════════════════════════════
// Signature History
// ═══════════════════════════════════════════════════════════════════════════

export interface SignatureInfo {
  /** RPC memo summary. Use only to shortlist receipts for verification. */
  memo?: string | null;
  signature: Signature;
  slot: bigint;
  blockTime: bigint | null;
  err: unknown | null;
  /**
   * Commitment level the RPC currently reports for this signature
   * ("processed" | "confirmed" | "finalized"), or null when unknown. Callers
   * that must distinguish finality (e.g. to decide whether a transaction body
   * is immutable) should treat everything short of "finalized" — including an
   * absent field from older mocks/callers — as not finalized.
   */
  confirmationStatus?: Commitment | null;
}

/**
 * Get transaction signatures for an address (newest first)
 */
export async function getSignaturesForAddress(
  rpc: SolanaRpc,
  address: Address,
  options?: {
    limit?: number;
    before?: Signature;
    until?: Signature;
    commitment?: "confirmed" | "finalized";
    minContextSlot?: Slot;
  }
): Promise<SignatureInfo[]> {
  const response = await withTransientRpcRetry(() =>
    rpc
      .getSignaturesForAddress(address, {
        limit: options?.limit ?? 100,
        ...(options?.before ? { before: options.before } : {}),
        ...(options?.until ? { until: options.until } : {}),
        commitment: options?.commitment ?? "confirmed",
        minContextSlot: options?.minContextSlot,
      })
      .send()
  );

  return response.map((item) => ({
    signature: item.signature,
    memo: item.memo ?? null,
    slot: item.slot,
    blockTime: item.blockTime ?? null,
    err: item.err ?? null,
    confirmationStatus: item.confirmationStatus ?? null,
  }));
}

// ═══════════════════════════════════════════════════════════════════════════
// Signature Status
// ═══════════════════════════════════════════════════════════════════════════

export interface SignatureStatusInfo {
  slot: Slot;
  confirmations: bigint | null;
  confirmationStatus: Commitment | null;
  err: TransactionError | null;
}

/**
 * A signature status's `err` with its instruction and account indices as numbers. Kit decodes
 * `getSignatureStatuses` without a numeric allowlist for `err`, so those indices arrive as bigints
 * although kit types them `number`, and `JSON.stringify` throws on them. The indices are small,
 * so the conversion is exact.
 *
 * @param err - The status's transaction error as kit decoded it.
 * @returns The same error with every bigint replaced by its number.
 */
function numericTransactionError(err: TransactionError): TransactionError {
  const decoded: unknown = JSON.parse(
    JSON.stringify(err, (_key, value: unknown) =>
      typeof value === "bigint" ? Number(value) : value
    )
  );
  // SAFETY: the round-trip only turns bigint indices into numbers, so the shape is still kit's TransactionError.
  return decoded as TransactionError;
}

/**
 * Batch-fetch status for multiple transaction signatures, retrying transient RPC failures.
 *
 * @param rpc - The Solana RPC to ask.
 * @param signatures - The signatures to look up, in the order statuses are returned.
 * @param options - Lookup options.
 * @param options.searchTransactionHistory - Search ledger history beyond the recent status cache.
 * @param options.minContextSlot - With history search, the lowest slot the answering node may be
 * at; a node behind it errors instead of answering.
 * @param options.commitment - With history search, the bank that answers and that
 * `minContextSlot` is checked against. Agave 4.4 and later honor it; older nodes ignore it and
 * answer from their processed bank.
 * @param options.retryDelaysMs - Backoff delays between transient-failure retries.
 * @returns Each signature's status, or null where the node has none.
 * @throws MinContextSlotNotReachedError when the response comes from a slot below
 * `minContextSlot`, so an upstream that ignores the option cannot report a landed signature absent.
 * @throws SdpRpcError `SOLANA_RPC_ERROR` when the response is short a status, which would
 * otherwise read as absence.
 */
export async function getSignatureStatuses(
  rpc: SolanaRpc,
  signatures: Signature[],
  options:
    | { searchTransactionHistory?: false; retryDelaysMs?: readonly number[] }
    | {
        searchTransactionHistory: true;
        minContextSlot?: Slot;
        commitment?: Commitment;
        retryDelaysMs?: readonly number[];
      } = {}
): Promise<Array<SignatureStatusInfo | null>> {
  if (signatures.length === 0) {
    return [];
  }

  const response = await withTransientRpcRetry(
    () =>
      (options.searchTransactionHistory
        ? rpc.getSignatureStatuses(
            signatures,
            // SAFETY: Agave's RpcSignatureStatusConfig accepts minContextSlot (a node behind it
            // errors instead of answering) and, from 4.4, commitment; kit's config type lags the
            // server and omits both.
            {
              searchTransactionHistory: true,
              minContextSlot: options.minContextSlot,
              commitment: options.commitment,
            } as Parameters<SolanaRpc["getSignatureStatuses"]>[1]
          )
        : rpc.getSignatureStatuses(signatures)
      ).send(),
    options.retryDelaysMs
  );
  if (
    options.searchTransactionHistory &&
    options.minContextSlot !== undefined &&
    response.context.slot < options.minContextSlot
  ) {
    throw new MinContextSlotNotReachedError(response.context.slot, options.minContextSlot);
  }
  if (response.value.length !== signatures.length) {
    throw solanaRpcError(
      `getSignatureStatuses returned ${response.value.length} statuses for ${signatures.length} signatures`
    );
  }

  return response.value.map((item) =>
    item
      ? {
          slot: item.slot,
          confirmations: item.confirmations,
          confirmationStatus: item.confirmationStatus,
          err: item.err === null ? null : numericTransactionError(item.err),
        }
      : null
  );
}

/**
 * How many blocks past a send's last valid block height a floored history null still proves the
 * send never landed. Past it the caller keeps the send unresolved and alerts. Sized for a
 * five-minute reconciler that was down for about an hour (9,000 blocks at Agave's 400 ms target
 * slot).
 *
 * The send could have landed up to 150 blocks before its last valid block height
 * (`MAX_PROCESSING_AGE`), so the history must cover 9,150 blocks. Agave purges each node's
 * blockstore oldest-slot-first by shred count, never by slot count (`--limit-blockstore-size`:
 * 400M shreds by default and no fewer than 100M; `ledger/src/blockstore/cleanup_service.rs`), and
 * skipped slots carry no shreds, so retention is counted in blocks and shrinks as load grows. A
 * node at Agave's smallest limit keeps 9,150 blocks until they average about 10,900 shreds
 * (~55,000 TPS at the 4 transactions a shred `ledger/src/shred.rs` assumes); an indexer-backed node
 * keeps everything. Snapshot-booted nodes and history-backend errors read as null (Agave `rpc.rs`
 * `.unwrap_or(None)`) are outside what any horizon can bound; reading every endpoint
 * (`getSignatureStatusesFromEveryEndpoint`) covers those.
 *
 * A history read for the `finalized` bank is floor-checked against the node's root on Agave 4.4
 * and later. Before 4.4 nodes ignore that commitment: SDP's own `context.slot` check is then the
 * only floor, and it tests the node's processed slot.
 */
export const VERDICT_HISTORY_HORIZON_BLOCKS = 9_000n;

/** A batch row whose blockhash a height read shows expired while its batch status was null. */
export interface ExpiredUnseenSignature {
  /** The row's position in the batch. */
  index: number;
  signature: Signature;
}

/**
 * Re-read the status of every expired, unseen signature from a node at least as current as the
 * height read that proved the expiry (`minContextSlot`), as sponsorship budget reconciliation
 * does. Per-request pool failover can answer the batch statuses from an endpoint behind the one
 * that answered the height, so a null batch status alone never proves a transaction absent.
 *
 * @param rpc - The cluster's pool client.
 * @param statuses - The batch statuses, by row index.
 * @param expired - The rows to re-read.
 * @param minContextSlot - The slot the height read was answered at.
 * @returns The batch statuses with each re-read status in place.
 * @throws When no node at `minContextSlot` answered (a served `-32016`, or
 * `MinContextSlotNotReachedError` from SDP's own check); the caller leaves those rows unjudged.
 */
export async function reReadExpiredStatuses(
  rpc: SolanaRpc,
  statuses: ReadonlyArray<SignatureStatusInfo | null>,
  expired: readonly ExpiredUnseenSignature[],
  minContextSlot: Slot
): Promise<Array<SignatureStatusInfo | null>> {
  const reRead = [...statuses];
  if (expired.length === 0) return reRead;
  const current = await getSignatureStatuses(
    rpc,
    expired.map(({ signature }) => signature),
    { searchTransactionHistory: true, minContextSlot }
  );
  for (const [position, { index }] of expired.entries()) {
    reRead[index] = current[position];
  }
  return reRead;
}

/** A batch row still waiting on the chain: its signature and its blockhash's last valid height. */
export interface AwaitingSignature {
  signature: Signature;
  lastValidBlockHeight: bigint;
}

/**
 * Prove every awaiting row whose blockhash `height` shows expired absent, by re-reading its status
 * at the height's slot (`reReadExpiredStatuses`). When no node at that slot answers, the batch
 * statuses come back unchanged and every expired row is `unproven`: the caller leaves those rows
 * unjudged this tick, so it neither rebroadcasts nor expires them.
 *
 * @param rpc - The cluster's pool client.
 * @param rows - The batch rows.
 * @param statuses - The batch statuses, by row index.
 * @param height - The finalized height read and the slot it was read at.
 * @param awaiting - The row's signature and last valid block height while it still awaits the
 * chain, or `null` to leave it out.
 * @param onUnreadable - Called with the re-read failure and how many expired rows it left unproven.
 * @returns The statuses with every expired row's re-read applied, and the unproven row indexes.
 */
export async function proveExpiredAbsence<Row>(
  rpc: SolanaRpc,
  rows: readonly Row[],
  statuses: ReadonlyArray<SignatureStatusInfo | null>,
  height: ChainHeight,
  awaiting: (row: Row, index: number) => AwaitingSignature | null,
  onUnreadable: (error: unknown, expired: number) => void
): Promise<{ statuses: Array<SignatureStatusInfo | null>; unproven: Set<number> }> {
  const expired = rows.flatMap((row, index) => {
    const pending = awaiting(row, index);
    return pending !== null && height.blockHeight > pending.lastValidBlockHeight
      ? [{ index, signature: pending.signature }]
      : [];
  });
  try {
    return {
      statuses: await reReadExpiredStatuses(rpc, statuses, expired, height.absoluteSlot),
      unproven: new Set(),
    };
  } catch (error) {
    onUnreadable(error, expired.length);
    return { statuses: [...statuses], unproven: new Set(expired.map(({ index }) => index)) };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Transaction Lookup
// ═══════════════════════════════════════════════════════════════════════════

export interface ParsedInstruction {
  programId: string;
  /** Ordered account addresses for non-parsed program instructions; empty when the RPC gave none. */
  accounts: string[];
  /** Base58-encoded instruction data for non-parsed program instructions. */
  data?: string | null;
  /** Present only for instructions the RPC could decode (e.g. spl-token-2022). */
  parsedType: string | null;
  /** Decoded instruction fields, when available. */
  info: Record<string, unknown> | null;
}

/** One token-account balance as the RPC reports it before or after a transaction. */
export interface ParsedTokenBalance {
  /** Index into the transaction's account keys. */
  accountIndex: number;
  mint: string;
  /** The token account's owner; absent from some RPC responses. */
  owner: string | null;
  /** Base units as a decimal integer string, exactly as reported. */
  amount: string;
  decimals: number;
}

export interface ParsedTransaction {
  slot: bigint;
  /** Unix seconds the cluster stamped on the block; absent or null when the RPC didn't report it. */
  blockTime?: bigint | null;
  /** Message account order, needed to attribute native SOL balance changes. */
  accountKeys: readonly string[];
  /** Whether metadata establishes success or failure; absent metadata is unknown. */
  executionResultKnown: boolean;
  err: unknown | null;
  fee?: bigint;
  preBalances?: readonly bigint[];
  postBalances?: readonly bigint[];
  /** SPL token balances touched by the transaction; empty when meta has none. */
  preTokenBalances?: ParsedTokenBalance[];
  postTokenBalances?: ParsedTokenBalance[];
  /** Top-level + inner instructions flattened, in no particular order. */
  instructions: ParsedInstruction[];
}

/** Normalized RPC receipt; missing token metadata remains distinguishable from empty arrays. */
export interface FetchedTransaction extends ParsedTransaction {
  /** The RPC receipt's first signature, checked against the lookup signature. */
  signature: string;
  preTokenBalances: ParsedTokenBalance[];
  postTokenBalances: ParsedTokenBalance[];
  tokenBalancesKnown: boolean;
}

/**
 * One `jsonParsed` transaction read, typed by kit's `getTransaction` overload.
 *
 * @param rpc - The RPC client.
 * @param signature - The transaction signature.
 * @param commitment - The read commitment.
 * @returns The transaction, or `null` when the RPC doesn't know the signature.
 */
function fetchJsonParsedTransaction(
  rpc: SolanaRpc,
  signature: Signature,
  commitment: "confirmed" | "finalized"
) {
  return rpc
    .getTransaction(signature, {
      commitment,
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send();
}

type JsonParsedTransaction = NonNullable<Awaited<ReturnType<typeof fetchJsonParsedTransaction>>>;
type JsonParsedInstruction =
  JsonParsedTransaction["transaction"]["message"]["instructions"][number];
type JsonParsedTokenBalance = NonNullable<
  NonNullable<JsonParsedTransaction["meta"]>["preTokenBalances"]
>[number];

const toParsedInstruction = (ix: JsonParsedInstruction): ParsedInstruction =>
  "parsed" in ix
    ? {
        programId: ix.programId,
        accounts: [],
        data: null,
        parsedType: ix.parsed.type,
        info: ix.parsed.info ? Object.fromEntries(Object.entries(ix.parsed.info)) : null,
      }
    : {
        programId: ix.programId,
        accounts: [...ix.accounts],
        data: ix.data,
        parsedType: null,
        info: null,
      };

export const toParsedTokenBalance = (balance: JsonParsedTokenBalance): ParsedTokenBalance => ({
  accountIndex: Number(balance.accountIndex),
  mint: balance.mint,
  owner: balance.owner ?? null,
  amount: String(balance.uiTokenAmount.amount),
  decimals: Number(balance.uiTokenAmount.decimals),
});

export interface TokenBalanceDelta {
  /** Σpost − Σpre in base units; negative when the owner paid out. */
  baseUnits: bigint;
  decimals: number;
}

/**
 * Net change of one owner's holdings of one mint across a landed transaction,
 * summed over every token account the RPC attributes to that owner and mint.
 * A token account the transaction creates has no pre entry and counts from
 * zero; one it closes has no post entry and counts to zero.
 *
 * Returns null when neither side names the pair at all: that is "not
 * observed", which callers must keep distinct from a zero delta.
 */
export function tokenBalanceDelta(
  transaction: Pick<ParsedTransaction, "preTokenBalances" | "postTokenBalances">,
  match: { mint: string; owner: string }
): TokenBalanceDelta | null {
  const matches = (balance: ParsedTokenBalance) =>
    balance.mint === match.mint && balance.owner === match.owner;
  const pre = (transaction.preTokenBalances ?? []).filter(matches);
  const post = (transaction.postTokenBalances ?? []).filter(matches);
  if (pre.length === 0 && post.length === 0) return null;

  const decimals = (post[0] ?? pre[0])?.decimals ?? 0;
  const sum = (balances: ParsedTokenBalance[]) =>
    balances.reduce((total, balance) => total + BigInt(balance.amount), 0n);
  return { baseUnits: sum(post) - sum(pre), decimals };
}

const tokenAmount = z
  .string()
  .regex(/^\d{1,20}$/)
  .transform(BigInt)
  .pipe(z.uint64());

/** A delegated balance may stay unchanged. Establish the pre-balance
 * without assuming a matching post-balance or a transfer took place. */
export function singleTokenBalanceBefore(
  rows: readonly ParsedTokenBalance[],
  match: TokenMatch,
  decimals: number
): string | undefined {
  const balances = rows.filter(
    (row) => row.mint === match.mint && (!row.owner || row.owner === match.owner)
  );
  const before = balances[0];
  if (
    balances.length !== 1 ||
    !before?.owner ||
    before.decimals !== decimals ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 255 ||
    !tokenAmount.safeParse(before.amount).success
  )
    return;
  return before.amount;
}

type TokenMetadataProblem =
  | "token_metadata_missing"
  | "token_owner_missing"
  | "token_metadata_inconsistent";

type TokenEvidence =
  | { delta: TokenBalanceDelta | null }
  | { reason: TokenMetadataProblem | "token_identity_changed" };
type TokenMatch = { mint: string; owner: string };
type AccountBalances = { pre?: ParsedTokenBalance; post?: ParsedTokenBalance };

function createdAccount(tx: FetchedTransaction, balance: ParsedTokenBalance): boolean {
  const { accountIndex, mint, owner } = balance;
  if (tx.preBalances?.[accountIndex] === 0n) return true;
  // An ATA can be prefunded. Require initialization, since idempotent
  // creation can reuse an existing account. A close followed by a reopen
  // cannot prove that the account started empty.
  let initialized = false;
  for (const { programId, parsedType, info } of tx.instructions) {
    if (
      (programId !== SPL_TOKEN_PROGRAMS["spl-token"] &&
        programId !== SPL_TOKEN_PROGRAMS["token-2022"]) ||
      info?.account !== tx.accountKeys[accountIndex]
    )
      continue;
    if (parsedType === "closeAccount") return false;
    if (
      (parsedType === "initializeAccount" ||
        parsedType === "initializeAccount2" ||
        parsedType === "initializeAccount3") &&
      info?.mint === mint &&
      info?.owner === owner
    )
      initialized = true;
  }
  return initialized;
}

/** Index by the message account, since pre/post arrays can differ in order and length. */
function indexTokenBalances(
  tx: FetchedTransaction,
  match: TokenMatch
): Map<number, AccountBalances> | TokenMetadataProblem {
  if (!tx.tokenBalancesKnown) return "token_metadata_missing";
  const { cluster } = currentClusterScope();
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(match.mint);
  let decimals = token?.clusters.includes(cluster) ? token.decimals : undefined;
  const accounts = new Map<number, AccountBalances>();
  for (const [side, rows] of [
    ["pre", tx.preTokenBalances],
    ["post", tx.postTokenBalances],
  ] as const) {
    for (const row of rows) {
      const account = accounts.get(row.accountIndex) ?? {};
      if (!row.mint || !tx.accountKeys[row.accountIndex] || account[side])
        return "token_metadata_inconsistent";
      account[side] = row;
      accounts.set(row.accountIndex, account);
      if (row.mint !== match.mint) continue;
      if (!row.owner) return "token_owner_missing";
      decimals ??= row.decimals;
      if (
        !Number.isInteger(row.decimals) ||
        row.decimals < 0 ||
        row.decimals > 255 ||
        row.decimals !== decimals ||
        !tokenAmount.safeParse(row.amount).success
      )
        return "token_metadata_inconsistent";
    }
  }
  return accounts;
}

/**
 * A missing balance cannot stand for zero unless the transaction created
 * or closed that account. Otherwise a missing starting balance could book the
 * receiver's entire existing balance as income. Keep incomplete metadata
 * distinct from a complete receipt with no matching credit.
 */
export function tokenBalanceEvidence(tx: FetchedTransaction, match: TokenMatch): TokenEvidence {
  const accounts = indexTokenBalances(tx, match);
  if (typeof accounts === "string") return { reason: accounts };
  const matches = (row?: ParsedTokenBalance) =>
    row?.mint === match.mint && row.owner === match.owner;
  for (const [index, { pre, post }] of accounts) {
    if (!matches(pre) && !matches(post)) continue;
    if (pre && post && (pre.mint !== post.mint || pre.owner !== post.owner))
      return { reason: "token_identity_changed" };
    if (!pre && post && !createdAccount(tx, post)) return { reason: "token_metadata_missing" };
    if (!post && tx.postBalances?.[index] !== 0n) return { reason: "token_metadata_missing" };
  }
  return { delta: tokenBalanceDelta(tx, match) };
}

/**
 * Fetch a confirmed transaction with its instructions decoded (`jsonParsed`).
 *
 * Returns `null` when the signature is unknown to the RPC. Top-level and inner
 * instructions are flattened into a single list so callers can inspect what the
 * transaction actually did (e.g. verifying it initialized a specific mint).
 *
 * @throws TransactionSignatureMismatchError for a missing or mismatched first signature.
 */
export async function getTransaction(
  rpc: SolanaRpc,
  signature: Signature,
  commitment: "confirmed" | "finalized" = "confirmed"
): Promise<FetchedTransaction | null> {
  const receipt = await getTransactionWithReceipt(rpc, signature, commitment);
  return receipt?.parsed ?? null;
}

/** Parsed balance evidence and the original instruction groups from one RPC read. */
export interface TransactionReceipt {
  parsed: FetchedTransaction;
  response: JsonParsedTransaction;
}

/** Preserve the RPC instruction groups when a provider needs its receipt too. */
export async function getTransactionWithReceipt(
  rpc: SolanaRpc,
  signature: Signature,
  commitment: "confirmed" | "finalized"
): Promise<TransactionReceipt | null> {
  const response = await withTransientRpcRetry(() =>
    fetchJsonParsedTransaction(rpc, signature, commitment)
  );

  if (!response) {
    return null;
  }

  if (response.transaction.signatures?.[0] !== signature) {
    throw new TransactionSignatureMismatchError();
  }

  const topLevel = response.transaction.message.instructions ?? [];
  const inner = (response.meta?.innerInstructions ?? []).flatMap(
    (group) => group.instructions ?? []
  );

  const parsed: FetchedTransaction = {
    slot: response.slot,
    blockTime: response.blockTime,
    signature,
    accountKeys: response.transaction.message.accountKeys.map((key) =>
      typeof key === "string" ? key : key.pubkey
    ),
    executionResultKnown: response.meta?.err !== undefined,
    err: response.meta?.err ?? null,
    fee: response.meta?.fee ?? 0n,
    preBalances: response.meta?.preBalances ?? [],
    postBalances: response.meta?.postBalances ?? [],
    tokenBalancesKnown:
      response.meta?.preTokenBalances != null && response.meta.postTokenBalances != null,
    preTokenBalances: (response.meta?.preTokenBalances ?? []).map(toParsedTokenBalance),
    postTokenBalances: (response.meta?.postTokenBalances ?? []).map(toParsedTokenBalance),
    instructions: [...topLevel, ...inner].map(toParsedInstruction),
  };
  return { parsed, response };
}
