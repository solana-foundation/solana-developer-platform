import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcTransport } from "@solana/kit";
import { fetchWithReadSocketRetry } from "./socket-retry";

export interface RpcReadSlots {
  oldest: number;
  newest: number;
}

const observedSlots = new AsyncLocalStorage<{ range?: RpcReadSlots; incomplete: boolean }>();

/** Capture the range of banks used by a single provider batch. A slot lookup
 * alone says nothing about the balances. Never issue a separate request. */
export function captureRpcReadSlots<T>(read: () => Promise<T>) {
  return observedSlots.run({ incomplete: false }, async () => {
    const value = await read();
    const observed = observedSlots.getStore();
    return { value, slots: observed?.incomplete ? undefined : observed?.range };
  });
}

const reads = new AsyncLocalStorage<{
  minimumSlot: number;
  commitment: "confirmed" | "finalized";
  observations: number;
  stale: boolean;
}>();
const contextMethods = new Map([
  ["getAccountInfo", 1],
  ["getMultipleAccounts", 1],
  ["getBalance", 1],
  ["getProgramAccounts", 1],
  ["getTokenAccountsByOwner", 2],
  ["getTokenAccountsByDelegate", 2],
  ["getTokenAccountBalance", 1],
  ["getTokenSupply", 1],
]);
const acceptsMinimumSlot = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getBalance",
  "getTokenAccountsByOwner",
  "getTokenAccountsByDelegate",
  "getProgramAccounts",
  "getSlot",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read at or after the observed slot, at the requested commitment. */
export function withMinimumRpcSlot<T>(
  minimumSlot: number,
  read: () => Promise<T>,
  commitment: "confirmed" | "finalized" = "confirmed"
): Promise<T> {
  if (!Number.isSafeInteger(minimumSlot) || minimumSlot < 0) {
    throw new Error("Invalid minimum RPC context slot");
  }
  return reads.run({ minimumSlot, commitment, observations: 0, stale: false }, async () => {
    const value = await read();
    if (reads.getStore()?.stale || reads.getStore()?.observations === 0) {
      throw new Error("Balance read did not establish its RPC context slot");
    }
    return value;
  });
}

/** Run one read of a minimum-slot scope so its failure leaves the scope's other reads valid. */
export async function withOwnRpcReadScope<T>(read: () => Promise<T>): Promise<T> {
  const parent = reads.getStore();
  if (!parent) return read();
  const own = { ...parent, observations: 0, stale: false };
  const value = await reads.run(own, read);
  if (own.stale) throw new Error("Balance read did not establish its RPC context slot");
  parent.observations += own.observations;
  return value;
}

/** The minimum slot the current balance-read scope requires, if any. */
export function currentMinimumRpcSlot(): number | undefined {
  return reads.getStore()?.minimumSlot;
}

let readClock = 0;
const readFloors = new AsyncLocalStorage<number>();

/** A process-local stamp, strictly greater than every stamp taken before it. */
export function readStamp(): number {
  readClock += 1;
  return readClock;
}

/**
 * Run `read` so in-flight sharing below it joins only requests stamped after
 * `floor`, never one sent before it. Chain freshness still comes from the
 * minimum-slot scope.
 */
export function withReadFloor<T>(floor: number, read: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(floor) || floor < 0) {
    throw new Error("Invalid read floor");
  }
  return readFloors.run(floor, read);
}

/** The current read's floor, if any. A shared request stamped at or before it is never joined. */
export function readFloor(): number | undefined {
  return readFloors.getStore();
}

/** Only scoped balance reads change commitment; execution and history do not. */
export function prepareRpcRead(payload: unknown): unknown {
  const context = reads.getStore();
  if (context && Array.isArray(payload)) {
    context.stale = true;
    throw new Error("Batched RPC balance reads require individual context validation");
  }
  const request = record(payload);
  if (
    !context &&
    observedSlots.getStore() &&
    request?.method === "getProgramAccounts" &&
    Array.isArray(request.params)
  ) {
    const params = [...request.params];
    params[1] = { ...record(params[1]), withContext: true };
    return { ...request, params };
  }
  if (!context || typeof request?.method !== "string") return payload;
  const index =
    request.method === "getSlot"
      ? 0
      : request.method === "getProgramAccounts"
        ? 1
        : contextMethods.get(request.method);
  if (index === undefined || !Array.isArray(request.params)) return payload;
  const params: unknown[] = [...request.params];
  const config = record(params[index]);
  params[index] = {
    ...config,
    commitment: context.commitment,
    ...(request.method === "getProgramAccounts" ? { withContext: true } : {}),
    ...(acceptsMinimumSlot.has(request.method) ? { minContextSlot: context.minimumSlot } : {}),
  };
  return { ...request, params };
}

/** Validate the returned bank even when the RPC accepts minContextSlot. */
export function observeRpcRead(payload: unknown, response: unknown): void {
  const context = reads.getStore();
  const capture = observedSlots.getStore();
  const method = record(payload)?.method;
  if (
    (!context && !capture) ||
    typeof method !== "string" ||
    (!contextMethods.has(method) && method !== "getSlot")
  )
    return;
  const envelope = record(response);
  if (envelope?.error !== undefined) {
    if (context) context.stale = true;
    return;
  }
  const slot =
    method === "getSlot" ? envelope?.result : record(record(envelope?.result)?.context)?.slot;
  const observed = typeof slot === "bigint" ? Number(slot) : slot;
  if (capture && method !== "getSlot") {
    if (typeof observed !== "number" || !Number.isSafeInteger(observed) || observed < 0) {
      capture.incomplete = true;
    } else if (capture.range) {
      capture.range.oldest = Math.min(capture.range.oldest, observed);
      capture.range.newest = Math.max(capture.range.newest, observed);
    } else {
      capture.range = { oldest: observed, newest: observed };
    }
  }
  if (!context) return;
  if (
    !Number.isSafeInteger(observed) ||
    typeof observed !== "number" ||
    observed < context.minimumSlot
  ) {
    context.stale = true;
    throw new Error("RPC balance read is behind the confirmed transaction slot");
  }
  if (method !== "getSlot") context.observations += 1;
}

/** Verify the context on the wire without changing the SDK's requested result shape. */
function restoreRpcResponse(payload: unknown, response: unknown): unknown {
  const request = record(payload);
  if ((!reads.getStore() && !observedSlots.getStore()) || request?.method !== "getProgramAccounts")
    return response;
  const config = Array.isArray(request.params) ? record(request.params[1]) : undefined;
  if (config?.withContext === true) return response;
  const envelope = record(response);
  const result = record(envelope?.result);
  return Array.isArray(result?.value) ? { ...envelope, result: result.value } : response;
}

/** `contextAwareRpcFetch` over `send`, e.g. a fetch that shares identical requests. */
export function withRpcReadContextFetch(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    if ((!reads.getStore() && !observedSlots.getStore()) || typeof init?.body !== "string")
      return send(input, init);
    const originalPayload: unknown = JSON.parse(init.body);
    const payload = prepareRpcRead(originalPayload);
    try {
      const response = await send(input, { ...init, body: JSON.stringify(payload) });
      if (response.ok) {
        const body: unknown = await response.clone().json();
        observeRpcRead(payload, body);
        const restored = restoreRpcResponse(originalPayload, body);
        if (restored !== body) {
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          headers.delete("content-encoding");
          return new Response(JSON.stringify(restored), {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
      } else {
        const context = reads.getStore();
        if (context) context.stale = true;
      }
      return response;
    } catch (error) {
      const context = reads.getStore();
      if (context) context.stale = true;
      throw error;
    }
  };
}

/** web3.js accepts a fetch seam; kit and direct JSON clients use the helpers above. */
export const contextAwareRpcFetch: typeof fetch = withRpcReadContextFetch(fetchWithReadSocketRetry);

/** Server-only middleware; the shared Solana client also serves browser callers. */
export function withRpcReadContext(transport: RpcTransport): RpcTransport {
  return async <T>(request: Parameters<RpcTransport>[0]) => {
    const payload = prepareRpcRead(request.payload);
    try {
      const response = await transport<T>({ ...request, payload });
      observeRpcRead(payload, response);
      return restoreRpcResponse(request.payload, response) as T;
    } catch (error) {
      const context = reads.getStore();
      if (context) context.stale = true;
      throw error;
    }
  };
}
