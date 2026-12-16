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
} from "@/db/repositories/earn-deposit-scans";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { isEarnEnabled } from "@/lib/feature-flags";
import type { Env } from "@/types/env";
import { verifyOwnerDepositReceipt } from "./owner-deposit-receipt";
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
    const page = await history(scan);
    if (!page.length && !scan.deposit_scan_before_signature) return null;
    const head =
      scan.deposit_scan_head_signature ?? page[0]?.signature ?? scan.deposit_scan_until_signature;
    const cursor = (before: string | null) => ({ id: scan.id, lease: scan.lease, before, head });
    const full = vaultRequestMemo("strategy-deposit", scan.build_id, false);
    const compact = vaultRequestMemo("strategy-deposit", scan.build_id, true);
    for (const entry of page) {
      // Allow for skew between block time and the database clock.
      if (entry.blockTime !== null && Number(entry.blockTime) < scan.prepared_epoch - 300)
        return cursor(null);
      if (entry.err !== null || !(entry.memo?.includes(full) || entry.memo?.includes(compact)))
        continue;
      const built = await requirePreparedStrategyTransaction(
        env,
        {
          organizationId: scan.organization_id,
          projectId: scan.project_id,
          custodyWalletId: null,
        },
        scan.build_id
      );
      if (built.movement_id !== null) return null;
      const receipt = await receipts(entry.signature, () =>
        getTransactionReceipt(rpc, entry.signature, "finalized")
      );
      if (!receipt?.parsed.executionResultKnown || receipt.parsed.slot !== entry.slot)
        throw new Error("Missing finalized transaction for Earn deposit candidate");
      const verified = await verifyOwnerDepositReceipt(built, receipt);
      // A copied memo must not shadow the actual transaction further back.
      if (!verified) return cursor(entry.signature);
      await recordOwnerDeposit(env, scan, built, verified);
      return null;
    }
    return cursor(page.length === PAGE_SIZE ? page[PAGE_SIZE - 1].signature : null);
  });
  const errors = [];
  const completed = [];
  for (const result of results) {
    if (result.status === "rejected") errors.push(result.reason);
    else if (result.value) completed.push(result.value);
  }
  await advanceDepositScans(db, completed);
  if (errors.length)
    throw new AggregateError(errors, `Could not check ${errors.length} Earn deposits`);
}
