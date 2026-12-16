import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  getSignaturesForAddress,
  getTransactionReceipt,
  type SignatureInfo,
  type TransactionReceipt,
} from "@sdp/rpc/solana";
import { address, signature } from "@solana/kit";
import { getDb } from "@/db/client";
import {
  advanceDepositScans,
  claimDepositScans,
  type DepositScan,
  pinDepositCandidate,
} from "@/db/repositories/earn-deposit-scans";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { isEarnEnabled } from "@/lib/feature-flags";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";
import { PendingOwnerDepositReceipt, verifyOwnerDepositReceipt } from "./owner-deposit-receipt";
import {
  recordOwnerDeposit,
  requirePreparedStrategyTransaction,
} from "./strategy-transactions.service";
import { vaultRequestMemo } from "./vault-execution.service";

const PAGE_SIZE = 200;

/** Limit sharing to this batch, including failures. The next tick retries. */
function oncePerBatch<T>() {
  const reads = new Map<string, Promise<T>>();
  return (key: string, read: () => Promise<T>) => {
    const existing = reads.get(key);
    if (existing) return existing;
    const pending = read();
    reads.set(key, pending);
    return pending;
  };
}

/** New signatures can arrive while a long page chain is being consumed. */
function findCandidate(scan: DepositScan, page: SignatureInfo[]) {
  const full = vaultRequestMemo("strategy-deposit", scan.build_id, false);
  const compact = vaultRequestMemo("strategy-deposit", scan.build_id, true);
  for (const entry of page) {
    // Allow for skew between block time and the database clock.
    if (entry.blockTime !== null && Number(entry.blockTime) < scan.prepared_epoch - 300)
      return null;
    if (entry.blockTime !== null && Number(entry.blockTime) > scan.deadline_epoch) continue;
    if (entry.err === null && (entry.memo?.includes(full) || entry.memo?.includes(compact)))
      return entry;
  }
  return page.length === PAGE_SIZE ? page[PAGE_SIZE - 1].signature : null;
}

/** One finalized page per distinct wallet and cursor, at most one receipt per
 * build per tick. The RPC memo can include a length prefix and other memos. */
export async function observeOwnerDeposits(env: Env) {
  const db = getDb(env);
  const scans = await claimDepositScans(db, currentClusterScope().environment, !isEarnEnabled(env));
  if (!scans.length) return;
  const rpc = createClusterRpc({ timeoutMs: 2_000 });
  const pages = oncePerBatch<SignatureInfo[]>();
  const receipts = oncePerBatch<TransactionReceipt | null>();
  function history(scan: DepositScan) {
    const {
      owner_address: owner,
      deposit_scan_before_signature: before,
      deposit_scan_until_signature: until,
    } = scan;
    const key = JSON.stringify([owner, before, until]);
    return pages(key, () =>
      getSignaturesForAddress(rpc, address(owner), {
        commitment: "finalized",
        limit: PAGE_SIZE,
        ...(before && { before: signature(before) }),
        ...(until && { until: signature(until) }),
      })
    );
  }

  const results = await mapSettledWithConcurrency(scans, 8, async (scan) => {
    let head = scan.deposit_scan_head_signature;
    const cursor = (before: string | null) => ({ id: scan.id, lease: scan.lease, before, head });
    let candidate: Pick<SignatureInfo, "signature" | "slot">;
    if (
      scan.deposit_scan_candidate_signature !== null &&
      scan.deposit_scan_candidate_slot !== null
    ) {
      candidate = {
        signature: signature(scan.deposit_scan_candidate_signature),
        slot: BigInt(scan.deposit_scan_candidate_slot),
      };
    } else {
      const page = await history(scan);
      if (!page.length && !scan.deposit_scan_before_signature && !scan.deposit_scan_final)
        return null;
      head ??= page[0]?.signature ?? scan.deposit_scan_until_signature;
      const match = findCandidate(scan, page);
      if (match === null || typeof match === "string") return cursor(match);
      candidate = match;
      if (!(await pinDepositCandidate(db, scan, head ?? candidate.signature, candidate)))
        return null;
    }
    const built = await requirePreparedStrategyTransaction(
      env,
      { organizationId: scan.organization_id, projectId: scan.project_id, custodyWalletId: null },
      scan.build_id
    );
    if (built.movement_id !== null) return null;
    const { signature: id, slot } = candidate;
    const receipt = await receipts(id, () => getTransactionReceipt(rpc, id, "finalized"));
    if (!receipt?.parsed.executionResultKnown || receipt.parsed.slot !== slot)
      throw new PendingOwnerDepositReceipt(
        "Missing finalized transaction for Earn deposit candidate"
      );
    if (receipt.parsed.blockTime != null && Number(receipt.parsed.blockTime) > scan.deadline_epoch)
      return cursor(id);
    const verified = await verifyOwnerDepositReceipt(built, receipt);
    logEvent("info", {
      event: "sdp_api_earn_owner_deposit_candidate",
      environment: scan.environment,
      provider: built.provider,
      outcome: verified ? "verified" : "unmatched",
    });
    // A copied memo must not shadow the actual transaction further back.
    if (!verified) return cursor(id);
    await recordOwnerDeposit(env, scan, built, verified);
    return null;
  });
  const errors = [];
  const completed = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      if (result.value) completed.push(result.value);
      continue;
    }
    const scan = scans[index];
    if (
      result.reason instanceof PendingOwnerDepositReceipt &&
      scan.deposit_scan_candidate_signature
    ) {
      // The first miss failed the tick. Keep retrying this signature without
      // turning every later tick into a new incident for the same receipt.
      logEvent("warn", {
        event: "sdp_api_earn_owner_deposit_receipt_pending",
        operation_id: scan.id,
        environment: scan.environment,
        reason: result.reason.message,
      });
    } else errors.push(result.reason);
  }
  await advanceDepositScans(db, completed);
  if (errors.length)
    throw new AggregateError(errors, `Could not check ${errors.length} Earn deposits`);
}
