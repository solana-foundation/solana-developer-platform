/**
 * Shared RPC helpers used by the Solana RPC layer and the fee-payment adapters.
 */

import {
  getSolanaErrorFromJsonRpcError,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_STATUS_NOT_AVAILABLE_YET,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_UNREACHABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
} from "@solana/kit";
import { z } from "zod";
import { RpcTimeoutError, SdpRpcError } from "./errors";

// Overloaded-gateway / timeout HTTP statuses worth retrying.
const TRANSIENT_HTTP_STATUS_CODES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

/**
 * JSON-RPC codes for a node that could not serve this request: unhealthy, behind the requested
 * slot, missing history or block status, or failing the attempt (`-32603`, which providers answer
 * for an upstream timeout). Nodes answer these with HTTP 200, so the managed pool reads them from
 * the body and sends a read to the next endpoint; a caller may also retry later.
 *
 * One table, so the pool's failover and the caller's retry never disagree about which codes are
 * worth another attempt.
 */
export const TRANSIENT_JSON_RPC_ERROR_CODES: ReadonlySet<number> = new Set([
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_STATUS_NOT_AVAILABLE_YET,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_UNREACHABLE,
  SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
]);

/**
 * Node and undici `code`s for a connection that failed, reset or timed out. `fetch` rejects with
 * a `TypeError` whose `cause` carries one; a caller walking a cause chain meets the code directly.
 * DNS `ENOTFOUND` is absent: a host that doesn't resolve is configuration, not load.
 */
const TRANSIENT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** The string `code` Node and undici errors carry; anything else parses as no code. */
const errorCodeSchema = z.object({ code: z.string() });

/** The string `code` on `value`, as Node and undici errors carry it. */
function errorCode(value: unknown): string | undefined {
  const parsed = errorCodeSchema.safeParse(value);
  return parsed.success ? parsed.data.code : undefined;
}

/**
 * A connection-level failure: a Node/undici error with a transient `code`, or `fetch`'s
 * `TypeError` whose `cause` has one, or a `TimeoutError` from `AbortSignal.timeout`.
 */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const code =
    errorCode(error) ?? (error instanceof TypeError ? errorCode(error.cause) : undefined);
  return code !== undefined && TRANSIENT_NETWORK_ERROR_CODES.has(code);
}

/**
 * Whether `error` is a JSON-RPC error kit decoded into a `SolanaError` with a code in
 * `TRANSIENT_JSON_RPC_ERROR_CODES`.
 *
 * @param error - The thrown or served error.
 * @returns `true` for a transient JSON-RPC code.
 */
export function isTransientJsonRpcError(error: unknown): boolean {
  return isSolanaError(error) && TRANSIENT_JSON_RPC_ERROR_CODES.has(error.context.__code);
}

/**
 * Returns `true` when an RPC failure is transient and therefore safe to retry: overloaded-gateway
 * HTTP statuses (408/429/5xx), SDP's own attempt deadline, a transient JSON-RPC code, and
 * connection-level failures from `fetch` or the socket.
 *
 * Classified by type and code only, never by message: kit replaces its messages with
 * `Solana error #<code>` under `NODE_ENV=production`, so text that matches in tests would not in
 * prod. Persistent failures (blockhash expiry, invalid transactions, insufficient funds, 401/403)
 * are excluded so callers don't retry unrecoverable submissions.
 */
export function isTransientRpcError(error: unknown): boolean {
  if (error instanceof RpcTimeoutError) return true;
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    return TRANSIENT_HTTP_STATUS_CODES.has(error.context.statusCode);
  }
  if (isTransientJsonRpcError(error)) return true;
  return isTransientNetworkError(error);
}

/**
 * Returns `true` when a transient failure came from Solana RPC itself: a kit `SolanaError`, an SDP
 * RPC error (the attempt deadline). The API answers these
 * `503 RPC_UNAVAILABLE` with reason `upstream_unavailable`. A bare network error is excluded,
 * since nothing tells an RPC fetch apart from any other `fetch` once it reaches the boundary.
 */
export function isRpcUpstreamUnavailable(error: unknown): boolean {
  return (isSolanaError(error) || error instanceof SdpRpcError) && isTransientRpcError(error);
}

/** An HTTP failure as the kit error `isTransientRpcError` classifies by status. */
export function rpcHttpError(response: Response): Error {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: response.headers,
    message: response.statusText,
    statusCode: response.status,
  });
}

const servedErrorSchema = z.object({ error: z.unknown() });

/**
 * `send` for a JSON-RPC client that reports failures without their status or code: a transient
 * answer throws the kit error `isTransientRpcError` recognises. Every other answer passes through.
 */
export function withTransientRpcErrorsFetch(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await send(input, init);
    if (TRANSIENT_HTTP_STATUS_CODES.has(response.status)) {
      await response.body?.cancel();
      throw rpcHttpError(response);
    }
    if (!response.ok) return response;
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    const served = servedErrorSchema.safeParse(body);
    if (served.success && served.data.error !== undefined) {
      const error = getSolanaErrorFromJsonRpcError(served.data.error);
      if (isTransientJsonRpcError(error)) throw error;
    }
    return response;
  };
}

const TRANSIENT_RPC_RETRY_DELAYS_MS = [250, 750, 1500];

const TRANSIENT_RPC_RETRY_BUDGET_MS = 45_000;

/**
 * Run an RPC operation, retrying transient failures (as classified by
 * `isTransientRpcError`) on a short backoff schedule, bounded by a total
 * elapsed-time budget. Persistent errors, errors that survive the whole
 * schedule, and errors past the budget are rethrown.
 */
export async function withTransientRpcRetry<T>(
  operation: () => Promise<T>,
  delaysMs: readonly number[] = TRANSIENT_RPC_RETRY_DELAYS_MS,
  options: { maxElapsedMs?: number } = {}
): Promise<T> {
  const maxElapsedMs = options.maxElapsedMs ?? TRANSIENT_RPC_RETRY_BUDGET_MS;
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (
        attempt === delaysMs.length ||
        !isTransientRpcError(error) ||
        Date.now() - startedAt >= maxElapsedMs
      ) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
  }

  throw lastError;
}
