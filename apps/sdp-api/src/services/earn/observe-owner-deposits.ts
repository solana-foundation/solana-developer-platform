import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  getSignaturesForAddress,
  getTransactionReceipt,
  type SignatureInfo,
  type TransactionReceipt,
} from "@sdp/rpc/solana";
import {
  EARN_DEPOSIT_RECEIPT_STATUSES,
  EARN_DEPOSIT_SCAN_TRANSITIONS,
  type EarnDepositScanStatus,
} from "@sdp/types/earn";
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

  async function nextStep(scan: DepositScan) {
    let head = scan.deposit_scan_head_signature;
    const cursor = (status: EarnDepositScanStatus, before: string | null) => ({
      id: scan.id,
      lease: scan.lease,
      status,
      before,
      head,
    });
    const check = (
      status: (typeof EARN_DEPOSIT_RECEIPT_STATUSES)[number],
      candidate: Pick<SignatureInfo, "signature" | "slot">
    ) => ({
      candidate,
      status,
      rejected: cursor(EARN_DEPOSIT_SCAN_TRANSITIONS[status].rejected, candidate.signature),
    });
    const stage = scan.deposit_scan_status;
    switch (stage) {
      case "completed":
        return null;
      case "receipt":
      case "awaiting_time":
      case "final_receipt": {
        if (!scan.deposit_scan_candidate_signature || scan.deposit_scan_candidate_slot === null)
          throw new Error("Missing pinned Earn deposit signature or slot");
        return check(stage, {
          signature: signature(scan.deposit_scan_candidate_signature),
          slot: BigInt(scan.deposit_scan_candidate_slot),
        });
      }
      case "ready":
      case "paging":
      case "final_pass": {
        const page = await history(scan);
        if (!page.length && stage === "ready") return null;
        head ??= page[0]?.signature ?? scan.deposit_scan_until_signature;
        const match = findCandidate(scan, page);
        const next = EARN_DEPOSIT_SCAN_TRANSITIONS[stage];
        if (match === null) return cursor(next.exhausted, null);
        if (typeof match === "string") return cursor(next.more, match);
        // Only a new pass after the deadline can see a late transaction.
        // Persist the need for a timestamp across direct receipt retries.
        const status =
          stage === "final_pass" && match.blockTime === null
            ? EARN_DEPOSIT_SCAN_TRANSITIONS.final_pass.undated
            : next.match;
        const pinned = await pinDepositCandidate(db, scan, head ?? match.signature, status, match);
        return pinned ? check(status, match) : null;
      }
      default:
        throw new Error(`Unknown Earn deposit scan status: ${stage satisfies never}`);
    }
  }

  const results = await mapSettledWithConcurrency(scans, 8, async (scan) => {
    const step = await nextStep(scan);
    if (!step || !("candidate" in step)) return step;
    const built = await requirePreparedStrategyTransaction(
      env,
      { organizationId: scan.organization_id, projectId: scan.project_id, custodyWalletId: null },
      scan.build_id
    );
    if (built.movement_id !== null) return null;
    const { signature: id, slot } = step.candidate;
    const receipt = await receipts(id, () => getTransactionReceipt(rpc, id, "finalized"));
    if (!receipt?.parsed.executionResultKnown || receipt.parsed.slot !== slot)
      throw new PendingOwnerDepositReceipt(
        "Missing finalized transaction for Earn deposit candidate"
      );
    if (receipt.parsed.blockTime != null && Number(receipt.parsed.blockTime) > scan.deadline_epoch)
      return step.rejected;
    const verified = await verifyOwnerDepositReceipt(built, receipt);
    if (verified && step.status === "awaiting_time" && receipt.parsed.blockTime == null)
      throw new PendingOwnerDepositReceipt("Missing landing time for finalized Earn deposit");
    logEvent("info", {
      event: "sdp_api_earn_owner_deposit_candidate",
      environment: scan.environment,
      provider: built.provider,
      outcome: verified ? "verified" : "unmatched",
    });
    // A copied memo must not shadow the actual transaction further back.
    if (!verified) return step.rejected;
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
      EARN_DEPOSIT_RECEIPT_STATUSES.some((status) => status === scan.deposit_scan_status)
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
