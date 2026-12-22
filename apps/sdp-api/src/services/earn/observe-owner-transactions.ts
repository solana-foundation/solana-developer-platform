import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  getChainHeight,
  getSignaturesForAddress,
  getTransactionWithReceipt,
  type SignatureInfo,
  type TransactionReceipt,
} from "@sdp/rpc/solana";
import {
  EARN_OWNER_RECEIPT_STATUSES,
  EARN_OWNER_SCAN_TRANSITIONS,
  type EarnOwnerTransactionScanStatus,
} from "@sdp/types/earn";
import { address, type Slot, signature } from "@solana/kit";
import { getDb } from "@/db/client";
import {
  advanceOwnerTransactionScans,
  claimOwnerTransactionScans,
  holdOwnerCandidate,
  type OwnerTransactionScan,
  pinOwnerCandidate,
  waitsForEarlierDeposit,
} from "@/db/repositories/earn-owner-transaction-scans";
import type { EarnWalletTransactionRow } from "@/db/repositories/earn-wallet-transactions.repository";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { internalError } from "@/lib/errors";
import { isEarnEnabled } from "@/lib/feature-flags";
import { logEvent } from "@/runtime/money-path-events";
import type { Env } from "@/types/env";
import {
  ContradictedOwnerReceipt,
  PendingOwnerReceipt,
  type VerifiedOwnerTransaction,
  verifyOwnerTransactionReceipt,
} from "./owner-transaction-receipt";
import {
  recordOwnerTransaction,
  requirePreparedStrategyTransaction,
} from "./strategy-transactions.service";
import { vaultRequestMemo } from "./vault-execution.service";

const PAGE_SIZE = 200;
const MISSING_LANDING_TIME = "Missing landing time for finalized Earn owner transaction";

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
function findCandidate(scan: OwnerTransactionScan, page: SignatureInfo[]) {
  const memoKind = scan.direction === "deposit" ? "strategy-deposit" : "strategy-withdrawal";
  const full = vaultRequestMemo(memoKind, scan.build_id, false);
  const compact = vaultRequestMemo(memoKind, scan.build_id, true);
  for (const entry of page) {
    // A refresh includes the previous pass's head. It already checked this far.
    if (entry.signature === scan.owner_scan_until_signature) return null;
    // Allow for skew between block time and the database clock.
    if (entry.blockTime !== null && Number(entry.blockTime) < scan.prepared_epoch - 300)
      return null;
    if (entry.blockTime !== null && Number(entry.blockTime) > scan.deadline_epoch) continue;
    if (entry.err === null && (entry.memo?.includes(full) || entry.memo?.includes(compact)))
      return entry;
  }
  return page.length === PAGE_SIZE ? page[PAGE_SIZE - 1].signature : null;
}

/** A pass keeps its head. A new pass starts at the newest entry, or at the last
 * full pass when nothing is newer. The slot travels with the signature. */
function passHead(scan: OwnerTransactionScan, page: SignatureInfo[]) {
  if (scan.owner_scan_head_signature !== null)
    return { signature: scan.owner_scan_head_signature, slot: scan.owner_scan_head_slot };
  const [newest] = page;
  return newest
    ? { signature: newest.signature, slot: newest.slot.toString() }
    : { signature: scan.owner_scan_until_signature, slot: scan.owner_scan_until_slot };
}

/** Share finalized pages and receipts within the batch. A final pass uses a
 * shared finalized bank and only reads history after that bank passes the deadline. */
export async function observeOwnerTransactions(env: Env) {
  const db = getDb(env);
  const scans = await claimOwnerTransactionScans(
    db,
    currentClusterScope().environment,
    !isEarnEnabled(env)
  );
  if (!scans.length) return;
  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true, timeoutMs: 2_000 });
  const pages = oncePerBatch<SignatureInfo[]>();
  const receipts = oncePerBatch<TransactionReceipt | null>();
  const finalBanks = oncePerBatch<{ slot: Slot; blockTime: bigint | null }>();
  async function history(scan: OwnerTransactionScan) {
    let minContextSlot: Slot | undefined;
    if (scan.owner_scan_status === "final_pass") {
      const bank = await finalBanks("finalized", async () => {
        const { absoluteSlot } = await getChainHeight(rpc, "finalized");
        const blockTime = await rpc.getBlockTime(absoluteSlot).send();
        return { slot: absoluteSlot, blockTime };
      });
      // A wallet can land near the deadline and only finalize after it.
      // Require the history endpoint to serve at or past this bank too.
      if (bank.blockTime === null || Number(bank.blockTime) <= scan.deadline_epoch) return null;
      minContextSlot = bank.slot;
    }
    const { owner_address: owner, owner_scan_before_signature: before } = scan;
    // The previous worker saved only a signature. On a quiet wallet an
    // exclusive until would hide its slot and keep a withdrawal waiting.
    const until =
      scan.direction === "deposit" && before === null && scan.owner_scan_until_slot === null
        ? null
        : scan.owner_scan_until_signature;
    const key = JSON.stringify([owner, before, until, minContextSlot?.toString()]);
    return pages(key, () =>
      getSignaturesForAddress(rpc, address(owner), {
        commitment: "finalized",
        minContextSlot,
        limit: PAGE_SIZE,
        ...(before && { before: signature(before) }),
        ...(until && { until: signature(until) }),
      })
    );
  }

  async function nextStep(scan: OwnerTransactionScan) {
    let head: { signature: string | null; slot: string | null } = {
      signature: scan.owner_scan_head_signature,
      slot: scan.owner_scan_head_slot,
    };
    const cursor = (
      status: EarnOwnerTransactionScanStatus,
      before: string | null,
      fromStatus = scan.owner_scan_status
    ) => ({
      id: scan.id,
      actionId: scan.action_id,
      lease: scan.lease,
      fromStatus,
      status,
      before,
      head: head.signature,
      headSlot: head.slot,
    });
    const check = (
      status: (typeof EARN_OWNER_RECEIPT_STATUSES)[number],
      candidate: Pick<SignatureInfo, "signature" | "slot">
    ) => ({
      candidate,
      status,
      // A newly found receipt is pinned before this result can advance its cursor.
      rejected: cursor(EARN_OWNER_SCAN_TRANSITIONS[status].rejected, candidate.signature, status),
    });
    const stage = scan.owner_scan_status;
    switch (stage) {
      case "completed":
      case "held":
        return null;
      case "receipt":
      case "awaiting_time":
      case "final_receipt": {
        if (!scan.owner_scan_candidate_signature || scan.owner_scan_candidate_slot === null)
          throw internalError("Missing pinned Earn owner transaction signature or slot");
        return check(stage, {
          signature: signature(scan.owner_scan_candidate_signature),
          slot: BigInt(scan.owner_scan_candidate_slot),
        });
      }
      case "ready":
      case "paging":
      case "final_pass": {
        const page = await history(scan);
        if (page === null || (!page.length && stage === "ready")) return null;
        head = passHead(scan, page);
        const match = findCandidate(scan, page);
        const next = EARN_OWNER_SCAN_TRANSITIONS[stage];
        if (match === null) return cursor(next.exhausted, null);
        if (typeof match === "string") return cursor(next.more, match);
        // Only a new pass after the deadline can see a late transaction.
        // Persist the need for a timestamp across direct receipt retries.
        const status =
          stage === "final_pass" && match.blockTime === null
            ? EARN_OWNER_SCAN_TRANSITIONS.final_pass.undated
            : next.match;
        const pinned = await pinOwnerCandidate(
          db,
          scan,
          { signature: head.signature ?? match.signature, slot: head.slot },
          status,
          match
        );
        return pinned ? check(status, match) : null;
      }
      default:
        throw internalError(`Unknown Earn owner transaction scan status: ${stage satisfies never}`);
    }
  }

  /** Already recorded, or an exit from discovered shares that waits for earlier
   * deposits it may spend. Waiting makes no RPC call. The pinned receipt retries
   * at the next lease. */
  async function skipsReceipt(
    scan: OwnerTransactionScan,
    built: EarnWalletTransactionRow,
    slot: Slot
  ) {
    if (built.movement_id !== null) return true;
    if (built.direction !== "withdrawal" || built.position_id !== null) return false;
    const waiting = await waitsForEarlierDeposit(db, scan, slot);
    if (waiting)
      logEvent("info", {
        event: "sdp_api_earn_owner_withdrawal_waiting",
        operation_id: scan.id,
        environment: scan.environment,
        provider: built.provider,
      });
    return waiting;
  }

  const results = await mapSettledWithConcurrency(scans, 8, async (scan) => {
    const step = await nextStep(scan);
    if (!step || !("candidate" in step)) return step;
    const built = await requirePreparedStrategyTransaction(
      env,
      { organizationId: scan.organization_id, projectId: scan.project_id, custodyWalletId: null },
      scan.build_id
    );
    const { signature: id, slot } = step.candidate;
    if (await skipsReceipt(scan, built, slot)) return null;
    const receipt = await receipts(id, () => getTransactionWithReceipt(rpc, id, "finalized"));
    if (!receipt?.parsed.executionResultKnown || receipt.parsed.slot !== slot)
      throw new PendingOwnerReceipt(
        "Missing finalized transaction for Earn owner transaction candidate"
      );
    if (receipt.parsed.blockTime != null && Number(receipt.parsed.blockTime) > scan.deadline_epoch)
      return step.rejected;
    // Undated, it may have landed after the deadline: neither record nor hold it yet.
    const undated = step.status === "awaiting_time" && receipt.parsed.blockTime == null;
    let verified: VerifiedOwnerTransaction | null;
    try {
      verified = await verifyOwnerTransactionReceipt(built, receipt);
    } catch (error) {
      if (!(error instanceof ContradictedOwnerReceipt)) throw error;
      if (undated) throw new PendingOwnerReceipt(MISSING_LANDING_TIME);
      // The owner's own signed message landed, and its finalized receipt
      // disproves the delivery. Re-reading cannot change it: alert once.
      if (await holdOwnerCandidate(db, scan, step.status, id))
        logEvent("error", {
          event: "sdp_api_earn_owner_transaction_held",
          operation_id: scan.id,
          environment: scan.environment,
          provider: built.provider,
          direction: scan.direction,
          reason: error.message,
        });
      return null;
    }
    if (verified && undated) throw new PendingOwnerReceipt(MISSING_LANDING_TIME);
    logEvent("info", {
      event: "sdp_api_earn_owner_transaction_candidate",
      environment: scan.environment,
      provider: built.provider,
      direction: scan.direction,
      outcome: verified ? "verified" : "unmatched",
    });
    // A copied memo must not shadow the actual transaction further back.
    if (!verified) return step.rejected;
    await recordOwnerTransaction(env, scan, built, verified);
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
      result.reason instanceof PendingOwnerReceipt &&
      EARN_OWNER_RECEIPT_STATUSES.some((status) => status === scan.owner_scan_status)
    ) {
      // The first miss failed the tick. Keep retrying this signature without
      // turning every later tick into a new incident for the same receipt.
      logEvent("warn", {
        event: "sdp_api_earn_owner_transaction_receipt_pending",
        operation_id: scan.id,
        direction: scan.direction,
        environment: scan.environment,
        reason: result.reason.message,
      });
    } else errors.push(result.reason);
  }
  await advanceOwnerTransactionScans(db, completed);
  if (errors.length)
    throw new AggregateError(errors, `Could not check ${errors.length} Earn owner transactions`);
}
