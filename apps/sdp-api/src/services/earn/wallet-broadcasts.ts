import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { type ChainHeight, getChainHeight, type SolanaRpc } from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  type Address,
  address,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Signature,
  signature,
} from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import {
  advanceWalletBroadcastScan,
  claimWalletBroadcastScans,
  recordWalletBroadcast,
  type WalletBroadcastScan,
} from "@/db/repositories/operations.repository";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { AppError, internalError, serviceUnavailable } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { hasFinalizedEvidence } from "@/services/custody/signing/async-transaction-receipt";
import type { Env } from "@/types/env";
import {
  readEarnOperationBuild,
  verifyEarnOperationSignature,
} from "./strategy-operation-build.service";
import { receiptEvidence } from "./strategy-transactions.service";

const SCAN_LIMIT = 32;
const HISTORY_LIMIT = 256;
const RECEIPT_LIMIT = 3;
// Allow another blockhash lifetime for history indexing. An empty scan
// never establishes nonexecution or permits replacement of the action.
const INDEXING_GRACE_BLOCKS = 150n;
const BLOCK_TIME_MARGIN_MS = 5 * 60_000;

const transactionError = z.union([z.null(), z.string().min(1), z.record(z.string(), z.unknown())]);
const historyPage = z
  .array(
    z.object({
      signature: z.string().transform((value) => signature(value)),
      slot: z.bigint().nonnegative(),
      blockTime: z.bigint().nullable(),
      memo: z.string().nullish(),
      confirmationStatus: z.literal("finalized"),
      err: transactionError,
    })
  )
  .max(HISTORY_LIMIT);
const receiptSchema = z.object({
  slot: z.bigint().nonnegative(),
  blockTime: z.bigint().nonnegative().nullish(),
  meta: z.object({ err: transactionError, logMessages: z.array(z.string()).nullish() }),
  transaction: z.tuple([z.base64(), z.literal("base64")]),
});

/** Both memo forms come from the actual message. A provider-signed plan
 * instead has a unique event signer and cannot accept an appended memo. */
function historyKey(unsigned: string, owner: string) {
  const transaction = getTransactionDecoder().decode(
    Uint8Array.from(Buffer.from(unsigned, "base64"))
  );
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const eventSigner = Object.entries(transaction.signatures).find(([, bytes]) => bytes !== null);
  if (eventSigner !== undefined) return { account: address(eventSigner[0]), memo: null };
  if (message.version === 0 || message.version === "legacy") {
    const memo = [...message.instructions]
      .reverse()
      .find(
        (instruction) =>
          message.staticAccounts[instruction.programAddressIndex] === MEMO_PROGRAM_ADDRESS
      );
    if (memo?.data?.length)
      return { account: address(owner), memo: Buffer.from(memo.data).toString("utf8") };
  }
  throw internalError("Prepared wallet transaction has no history binding");
}

/** Share successes and in-flight public reads only for this cluster and sweep. */
function sharedRead<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const existing = cache.get(key);
  if (existing) return existing;
  const result = read().catch((error: unknown) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, result);
  return result;
}

function walletHistory(rpc: SolanaRpc, height: ChainHeight) {
  const pages = new Map<string, Promise<z.infer<typeof historyPage>>>();
  const receipts = new Map<string, Promise<z.infer<typeof receiptSchema>>>();
  return {
    height: height.blockHeight,
    page(account: Address, before: string | null) {
      return sharedRead(pages, `${account}:${before ?? ""}`, async () => {
        const result = await rpc
          .getSignaturesForAddress(account, {
            commitment: "finalized",
            minContextSlot: height.absoluteSlot,
            limit: HISTORY_LIMIT,
            before: before === null ? undefined : signature(before),
          })
          .send();
        return historyPage.parse(result);
      });
    },
    receipt(id: Signature) {
      return sharedRead(receipts, id, async () => {
        const result = await rpc
          .getTransaction(id, {
            commitment: "finalized",
            encoding: "base64",
            maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
          })
          .send();
        return receiptSchema.parse(result);
      });
    },
  };
}

async function verifyWalletReceipt(
  build: Awaited<ReturnType<typeof readEarnOperationBuild>>,
  entry: z.infer<typeof historyPage>[number],
  receipt: z.infer<typeof receiptSchema>
) {
  if (receipt.slot !== entry.slot || (receipt.meta.err === null) !== (entry.err === null))
    throw internalError("Conflicting finalized wallet transaction history");
  const signed = await verifyEarnOperationSignature(build.target, receipt.transaction[0]).catch(
    (error: unknown) => {
      if (error instanceof AppError && error.code === "BAD_REQUEST") return null;
      throw error;
    }
  );
  if (signed === null) return null;
  if (signed.signature !== entry.signature)
    throw internalError("Finalized wallet receipt does not match its signature");
  const evidence = receiptEvidence(build.target, build.currentRelease);
  const context = {
    slot: receipt.slot.toString(),
    blockTime: (receipt.blockTime ?? entry.blockTime)?.toString() ?? null,
    logs: evidence === "events" ? (receipt.meta.logMessages ?? undefined) : undefined,
  };
  const failed = receipt.meta.err !== null;
  if (!failed && !hasFinalizedEvidence(context, evidence))
    throw serviceUnavailable("Waiting for finalized wallet evidence");
  return { signed, context, failed };
}

async function observeWalletBroadcast(
  env: Env,
  history: ReturnType<typeof walletHistory>,
  scan: WalletBroadcastScan
): Promise<boolean> {
  const { operation, source, scope } = scan.record;
  const action = operation.nextAction;
  if (!("ownerAddress" in source) || action?.type !== "sign_transaction" || !operation.buildRef)
    throw internalError("Invalid wallet broadcast preparation");
  const { account, memo } = historyKey(action.transaction, source.ownerAddress);
  const page = await history.page(account, scan.before);
  const pastWindow = history.height > BigInt(action.lastValidBlockHeight) + INDEXING_GRACE_BLOCKS;
  let before: string | null = null;
  let reads = 0;
  let build: Awaited<ReturnType<typeof readEarnOperationBuild>> | undefined;
  // Follow older pages only once the message cannot land on a newer page.
  // Keep a margin for clock skew between preparation and Solana block time.
  const earliest = Date.parse(operation.updatedAt) - BLOCK_TIME_MARGIN_MS;
  for (const entry of page) {
    if (entry.blockTime !== null && Number(entry.blockTime) * 1000 < earliest) break;
    before = entry.signature;
    // A provider can omit memo metadata. Check those bytes once on the
    // final pass, with the same per-page budget as a copied memo.
    if (memo !== null && (entry.memo ? !entry.memo.includes(memo) : !pastWindow)) continue;
    // A copied memo cannot consume a preparation. Use the same scoped
    // build, exact message and complete signature check as /submit.
    build ??= await readEarnOperationBuild(env, scope, operation, operation.buildRef);
    if (
      build.target.unsigned_transaction !== action.transaction ||
      build.target.last_valid_block_height !== action.lastValidBlockHeight
    )
      throw internalError("Wallet action does not match the stored preparation");
    const match = await verifyWalletReceipt(build, entry, await history.receipt(entry.signature));
    if (match !== null) return recordWalletBroadcast(getDb(env), scan, match.signed, match);
    if (++reads === RECEIPT_LIMIT) break;
  }
  if (pastWindow) {
    const more =
      reads === RECEIPT_LIMIT ||
      (page.length === HISTORY_LIMIT && before === page.at(-1)?.signature);
    await advanceWalletBroadcastScan(getDb(env), scan, more ? before : null);
  }
  return false;
}

/** Discover finalized owner sends without holding a submission lease during RPC. */
export async function observeEarnWalletBroadcasts(env: Env): Promise<void> {
  const { environment } = currentClusterScope();
  const db = getDb(env);
  const scans = await claimWalletBroadcastScans(db, environment, SCAN_LIMIT);
  if (!scans.length) return;
  const rpc = createClusterRpc({ timeoutMs: 2_000 });
  const history = walletHistory(rpc, await getChainHeight(rpc, "finalized"));
  const results = await mapSettledWithConcurrency(scans, 4, (scan) =>
    observeWalletBroadcast(env, history, scan)
  );
  const failures = results.filter((result) => result.status === "rejected");
  getLogger().info(
    {
      event: "earn_wallet_broadcast_scan",
      environment,
      scanned: scans.length,
      matched: results.filter((result) => result.status === "fulfilled" && result.value).length,
      errors: failures.length,
      saturated: scans.length === SCAN_LIMIT,
    },
    "Scanned prepared Earn wallet transactions"
  );
  if (failures.length > 0)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Earn wallet history scan failed"
    );
}
