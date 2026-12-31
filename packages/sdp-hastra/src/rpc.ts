import { createHash } from "node:crypto";
import { contextAwareRpcFetch } from "@sdp/rpc/read-context";
import { markRpcAttemptDeadline } from "@sdp/rpc/telemetry";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { RPC_READ_TIMEOUT_MS } from "./constants";
import { SdpHastraError, type SdpHastraErrorCode } from "./errors";
import type { HastraRuntime } from "./types";

export interface RpcAccount {
  data: Buffer;
  executable: boolean;
  owner: string;
}

/** A JSON-RPC reply. `result` has its own schema per method. */
const rpcReplySchema = z.object({ error: z.unknown().optional(), result: z.unknown().optional() });

/** A slot or a lamport amount: a whole number JavaScript holds exactly. */
export const rpcIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** A base64 account, or null for an address that has none. */
const rpcAccountSchema = z
  .object({
    data: z
      .union([z.string(), z.tuple([z.string(), z.string()])])
      .transform((data) => Buffer.from(typeof data === "string" ? data : data[0], "base64")),
    executable: z.boolean(),
    owner: z.string(),
  })
  .nullable();

/** One RPC read. A reply that never comes, or isn't what `resultSchema` says, fails with `code`. */
export async function rpcRequest<T>(
  runtime: HastraRuntime,
  method: string,
  params: unknown[],
  resultSchema: z.ZodType<T>,
  code: SdpHastraErrorCode,
  description: string
): Promise<T> {
  const unreadable = (cause: unknown) =>
    new SdpHastraError(code, `The Solana RPC returned an unreadable answer while ${description}.`, {
      cause,
    });
  let response: Response;
  try {
    response = await contextAwareRpcFetch(runtime.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: markRpcAttemptDeadline(AbortSignal.timeout(RPC_READ_TIMEOUT_MS)),
    });
  } catch (cause) {
    throw new SdpHastraError(code, `The Solana RPC failed while ${description}.`, { cause });
  }
  if (!response.ok) {
    throw new SdpHastraError(
      code,
      `The Solana RPC answered HTTP ${response.status} while ${description}.`
    );
  }
  const reply = rpcReplySchema.safeParse(
    await response.json().catch((cause: unknown) => {
      throw unreadable(cause);
    })
  );
  if (!reply.success) throw unreadable(reply.error);
  if (reply.data.error !== undefined || reply.data.result === undefined) {
    throw new SdpHastraError(code, `The Solana RPC returned an error while ${description}.`);
  }
  const result = resultSchema.safeParse(reply.data.result);
  if (!result.success) throw unreadable(result.error);
  return result.data;
}

export function decodeRpcAccount(value: unknown, address: string): RpcAccount | null {
  const account = rpcAccountSchema.safeParse(value);
  if (!account.success) {
    throw new SdpHastraError(
      "VAULT_UNREADABLE",
      `The Solana RPC returned malformed account data for ${address}.`,
      { cause: account.error }
    );
  }
  return account.data;
}

export function decodeRpcAccounts(
  values: readonly unknown[],
  addresses: readonly string[]
): (RpcAccount | null)[] {
  return addresses.map((address, index) => decodeRpcAccount(values[index] ?? null, address));
}

/** `getMultipleAccounts` left undecoded, so each account is decoded where it is checked. */
export async function getMultipleAccountWires(
  runtime: HastraRuntime,
  addresses: readonly string[],
  code: SdpHastraErrorCode
): Promise<unknown[]> {
  const { value } = await rpcRequest(
    runtime,
    "getMultipleAccounts",
    [addresses, { encoding: "base64", commitment: "confirmed" }],
    z.object({ value: z.array(z.unknown()).length(addresses.length) }),
    code,
    "reading Hastra accounts"
  );
  return value;
}

export async function getMultipleAccounts(
  runtime: HastraRuntime,
  addresses: readonly string[],
  code: SdpHastraErrorCode
): Promise<(RpcAccount | null)[]> {
  return decodeRpcAccounts(await getMultipleAccountWires(runtime, addresses, code), addresses);
}

export async function getAccount(
  runtime: HastraRuntime,
  address: string,
  code: SdpHastraErrorCode,
  commitment: "confirmed" | "finalized" = "confirmed"
): Promise<RpcAccount | null> {
  const { value } = await rpcRequest(
    runtime,
    "getAccountInfo",
    [address, { encoding: "base64", commitment }],
    z.object({ value: rpcAccountSchema }),
    code,
    `reading account ${address}`
  );
  return value;
}

/**
 * The vault token accounts the live configs named at the last validated state
 * read, per cluster. They ride in the identity request and stand in for a
 * vault read only where a live config still names the same address, so they
 * are never trusted and need no TTL.
 */
export const namedVaults = new Map<SolanaCluster, readonly string[]>();

/** Rent-exempt minimums are static per (cluster, endpoint, size). */
const RENT_MINIMUM_TTL_MS = 600_000;
const rentMinimums = new Map<string, { lamports: Promise<number>; expiresAt: number | null }>();

/** Test seam: forget remembered vault addresses and rent minimums. */
export function resetHastraReadCaches(): void {
  namedVaults.clear();
  rentMinimums.clear();
}

/** Shared while in flight, kept for the TTL on success, never kept on failure. */
export async function rentExemptMinimum(
  runtime: HastraRuntime,
  bytes: number,
  label: string
): Promise<number> {
  // A digest, so no key holds the RPC URL or its API key.
  const endpoint = createHash("sha256").update(runtime.rpcUrl).digest("hex").slice(0, 16);
  const key = `${runtime.cluster}\n${endpoint}\n${bytes}`;
  let entry = rentMinimums.get(key);
  if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    rentMinimums.delete(key);
    entry = undefined;
  }
  if (!entry) {
    entry = { lamports: readRentExemptMinimum(runtime, bytes, label), expiresAt: null };
    rentMinimums.set(key, entry);
  }
  const current = entry;
  try {
    const lamports = await current.lamports;
    if (rentMinimums.get(key) === current && current.expiresAt === null) {
      current.expiresAt = Date.now() + RENT_MINIMUM_TTL_MS;
    }
    return lamports;
  } catch (cause) {
    if (rentMinimums.get(key) === current) rentMinimums.delete(key);
    throw cause;
  }
}

function readRentExemptMinimum(
  runtime: HastraRuntime,
  bytes: number,
  label: string
): Promise<number> {
  return rpcRequest(
    runtime,
    // biome-ignore lint/security/noSecrets: public Solana JSON-RPC method name, not a credential.
    "getMinimumBalanceForRentExemption",
    [bytes, { commitment: "confirmed" }],
    rpcIntegerSchema,
    "VAULT_UNREADABLE",
    `reading ${label} rent`
  );
}
