import { decodeShieldedPoolError } from "@sdp/helius-rings-sdk/error-bridge";
import { createClusterRpc } from "@sdp/rpc/factory";
import {
  createRpc,
  createRpcFromTransport,
  getSignatureStatuses,
  type SolanaRpc,
  sendTransaction,
} from "@sdp/rpc/solana";
import { getBase64Codec } from "@solana/codecs";
import {
  type Blockhash,
  blockhash as checkedBlockhash,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isSolanaError,
  type Signature,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
} from "@solana/kit";
import {
  identifySystemInstruction,
  SYSTEM_PROGRAM_ADDRESS,
  SystemInstruction,
} from "@solana-program/system";
import { createCustomerRpcTransport } from "@/services/rpc-egress";
import type { Env } from "@/types/env";
import { RingsAdapterError, type RingsAdapterFailureCode } from "./adapter-error";

/**
 * Broadcasts the signed outer transaction through the configured Helius RPC.
 *
 * Failures are retryable because the RPC cannot tell a dropped transaction from
 * a transient outage. Retrying is only safe because of the submission outbox: a
 * resubmission sends the exact persisted bytes, where a rebuild could select
 * different notes and land a second transaction beside the first.
 */

export interface SubmitRingsOuterTransactionInput {
  env: Env;
  signedTxBase64: string;
  /** Persisted Rings connection URL. Legacy callers may omit it. */
  rpcUrl?: string;
  /** Test seam; production uses the scope's cluster pool. */
  rpc?: SolanaRpc;
}

export async function submitRingsOuterTransaction(
  input: SubmitRingsOuterTransactionInput
): Promise<string> {
  let resolvedRpcUrl: string | undefined;
  let rpc: SolanaRpc;
  if (input.rpc) {
    rpc = input.rpc;
  } else if (input.rpcUrl) {
    resolvedRpcUrl = input.rpcUrl;
    // A persisted connection URL is tenant-controlled, so outside development
    // it is dialed through the guarded transport: DNS-checked at connect time,
    // redirects re-guarded per hop. Development keeps the plain client — local
    // endpoints legitimately resolve to loopback.
    rpc =
      input.env.ENVIRONMENT === "development"
        ? createRpc(input.rpcUrl)
        : createRpcFromTransport(createCustomerRpcTransport(input.rpcUrl));
  } else {
    rpc = createClusterRpc();
  }
  const signedBytes = getBase64Codec().encode(input.signedTxBase64);

  try {
    return await sendTransaction(rpc, new Uint8Array(signedBytes));
  } catch (error) {
    const classified = classifySubmitError(error);
    throw new RingsAdapterError(classified.failureCode, classified.message, {
      retryable: classified.retryable,
      cause: error,
      // A connection URL can carry its key. Sanitize the exact endpoint while
      // retaining its origin for diagnostics.
      sensitiveUrls: resolvedRpcUrl ? [resolvedRpcUrl] : [],
    });
  }
}

const PREFLIGHT_LOG_TAIL = 3;

// `Program log: …` (program self-logs) and `Program X failed: …` (program-level
// panic reasons) are the two log shapes that carry diagnosis. Frame markers —
// invoke/success/consumed — never do, so filtering them out keeps the row
// message focused on the actual reason. Both alternatives are anchored so
// `failed:` appearing inside a log body doesn't slip through on its own.
const DIAGNOSTIC_LOG_LINE = /^Program (?:(?:log|data|return): |\S+ failed:)/;

interface ClassifiedSubmitError {
  failureCode: RingsAdapterFailureCode;
  message: string;
  retryable: boolean;
}

// Preflight failures: bytes were rejected before broadcast, so nothing landed
// and nothing will — escalate straight to manual_reconciliation_required so
// the void action unblocks the wallet without waiting for the sweep. Other
// submit failures stay ambiguous (bytes may have gone out) and retry-eligible.
function classifySubmitError(error: unknown): ClassifiedSubmitError {
  const fallback = error instanceof Error ? error.message : "transaction submission failed";

  if (
    isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)
  ) {
    const causeMessage = error.cause instanceof Error ? error.cause.message : null;
    const poolErrorName = decodeShieldedPoolCustomError(error);
    const namedCause =
      poolErrorName && causeMessage
        ? `${poolErrorName} (${causeMessage})`
        : (poolErrorName ?? causeMessage);
    const tail = readDiagnosticLogs(error).slice(-PREFLIGHT_LOG_TAIL).join(" | ");
    const head = namedCause ? `${fallback}: ${namedCause}` : fallback;
    return {
      failureCode: "manual_reconciliation_required",
      message: tail ? `${head} — ${tail}` : head,
      retryable: false,
    };
  }

  return { failureCode: "submit_failed", message: fallback, retryable: true };
}

// Walks the cause chain for an InstructionError.Custom SolanaError and, if the
// numeric code matches a Rings pool error, returns its symbolic name.
function decodeShieldedPoolCustomError(error: unknown): string | null {
  let current: unknown = error;
  while (current !== undefined && current !== null) {
    if (isSolanaError(current, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) {
      const code = current.context.code;
      if (typeof code === "number") {
        const decoded = decodeShieldedPoolError(code);
        if (decoded.kind === "known") return decoded.name;
      }
      return null;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function readDiagnosticLogs(error: unknown): readonly string[] {
  const logs = (error as { context?: { logs?: unknown } })?.context?.logs;
  if (!Array.isArray(logs)) return [];
  return logs.filter(
    (entry): entry is string => typeof entry === "string" && DIAGNOSTIC_LOG_LINE.test(entry)
  );
}

/**
 * Current chain height, for deciding whether signed bytes can still land.
 *
 * A string because the height is a uint64 compared against
 * `last_valid_block_height`, a NUMERIC column read as a string; `number` would
 * lose precision inside the range the column allows.
 */
export async function readRingsBlockHeight(rpc?: SolanaRpc): Promise<string | null> {
  try {
    return (await (rpc ?? createClusterRpc()).getBlockHeight().send()).toString();
  } catch {
    // Not knowing the height means this tick cannot judge expiry — a reason to
    // leave operations alone, not to abandon the rest of the sweep.
    return null;
  }
}

/** What the chain knows about a signature, where `null` is "could not ask". */
export type RingsSignatureOutcome = "landed" | "failed" | "absent";

/**
 * Asks the chain whether signed bytes ever executed.
 *
 * The history is searched because the recent-status cache holds only a few
 * hundred slots, far less than the indexing budget an operation is judged
 * against. Absence is reported only when the RPC answered and had nothing; a
 * call that fails returns `null`, since an unreachable RPC is not evidence a
 * transaction never landed.
 */
export async function readRingsSignatureStatus(input: {
  signature: string;
  rpc?: SolanaRpc;
}): Promise<RingsSignatureOutcome | null> {
  try {
    const rpc = input.rpc ?? createClusterRpc();
    const [status] = await getSignatureStatuses(rpc, [input.signature as Signature], {
      searchTransactionHistory: true,
    });

    if (!status) return "absent";
    return status.err === null ? "landed" : "failed";
  } catch {
    return null;
  }
}

/** The one RPC method the liveness read calls; `SolanaRpc` satisfies it. */
export interface BlockhashValidityRpc {
  isBlockhashValid(
    blockhash: Blockhash,
    config: { commitment: "processed" }
  ): { send(): Promise<{ value: boolean }> };
}

/**
 * Whether signed bytes can still land, judged by the blockhash they carry.
 *
 * The recorded `last_valid_block_height` is exact only for a spend: a shield's
 * builder takes its blockhash after the floor is recorded, so passing the floor
 * does not expire it. The blockhash in the bytes is what the cluster checks.
 * `null` is "could not tell": an RPC that failed, bytes that do not decode, or a
 * durable-nonce transaction, which never expires by blockhash.
 */
export async function readRingsTransactionLive(input: {
  signedTransaction: string;
  rpc?: BlockhashValidityRpc;
}): Promise<boolean | null> {
  let blockhash: Blockhash;
  try {
    const transaction = getTransactionDecoder().decode(
      getBase64Codec().encode(input.signedTransaction)
    );
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (!("instructions" in message)) return null;
    const [first] = message.instructions;
    // A durable-nonce transaction opens with AdvanceNonceAccount.
    const nonce =
      first !== undefined &&
      message.staticAccounts[first.programAddressIndex] === SYSTEM_PROGRAM_ADDRESS &&
      first.data !== undefined &&
      isAdvanceNonceInstruction(first.data);
    if (nonce || !("lifetimeToken" in message) || typeof message.lifetimeToken !== "string") {
      return null;
    }
    blockhash = checkedBlockhash(message.lifetimeToken);
  } catch {
    return null;
  }
  try {
    const rpc: BlockhashValidityRpc = input.rpc ?? createClusterRpc();
    return (await rpc.isBlockhashValid(blockhash, { commitment: "processed" }).send()).value;
  } catch {
    return null;
  }
}

/** Whether instruction data decodes as System's AdvanceNonceAccount; unknown data is not. */
function isAdvanceNonceInstruction(data: Parameters<typeof identifySystemInstruction>[0]): boolean {
  try {
    return identifySystemInstruction(data) === SystemInstruction.AdvanceNonceAccount;
  } catch {
    return false;
  }
}
