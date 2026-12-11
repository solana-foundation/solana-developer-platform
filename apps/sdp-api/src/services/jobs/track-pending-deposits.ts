/**
 * Background Job: Track Pending Private Channel Deposits
 *
 * State machine: pending → submitted → confirmed (terminal, best-effort) | failed.
 *
 * Reconciles non-terminal deposits each cron tick:
 *  1. `pending` with no signature, stuck > 5 min → failed (never broadcast).
 *  2. `submitted` with a signature → getSignatureStatuses on the deposit's
 *     project's configured RPC → `confirmed` / `failed`; signature not found + stale
 *     → failed. Status reads are batched per tick: every submitted signature
 *     targeting the same project RPC rides a single getSignatureStatuses call
 *     instead of one RPC round trip per row.
 *
 * `confirmed → settled` is not driven: the operator's channel-side credit is
 * off-chain and gateway `getTransaction` is Operator-only, so we can't observe
 * it. The UI surfaces the credit via the channel-balance read.
 *
 * The reconciler builds the project's RPC client on SDP's managed pool each
 * tick. The audit context on each deposit is never consulted here.
 * All status transitions are compare-and-swap (`expectedStatus`) so a concurrent
 * worker can't regress state.
 */

import { currentClusterScope } from "@sdp/rpc/scope";
import { getSignatureStatuses, type SignatureStatusInfo } from "@sdp/rpc/solana";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { Signature } from "@solana/kit";
import type {
  PrivateChannelDepositRepository,
  PrivateChannelDepositRow,
} from "@/db/repositories/private-channel-deposit.repository";
import type { PrivateChannelInstanceRow } from "@/db/repositories/private-channel-instance.repository";
import {
  createPrivateChannelDepositRepository,
  createPrivateChannelInstanceRepository,
} from "@/db/repositories/repository-factory";
import { getLogger } from "@/runtime/logger";
import { emitDepositEvent } from "@/services/private-channels/deposit-events";
import {
  loadProjectRpcClient,
  type PrivateChannelProjectRpcClient,
} from "@/services/private-channels/project-rpc";
import type { Env } from "@/types/env";

const STUCK_AFTER_MS = 5 * 60 * 1000;
const MAX_PER_RUN = 100;

function isStale(deposit: PrivateChannelDepositRow, now: number): boolean {
  // An unreadable clock cannot establish that the sending request has stopped.
  return now - parseStoredTimestamp(deposit.updated_at) > STUCK_AFTER_MS;
}

export async function trackPendingDeposits(env: Env): Promise<void> {
  const repo = createPrivateChannelDepositRepository(env);
  const instanceRepo = createPrivateChannelInstanceRepository(env);
  const pending = await repo.listNonTerminal({
    environment: currentClusterScope().environment,
    limit: MAX_PER_RUN,
  });
  if (pending.length === 0) {
    return;
  }

  // Cache instance rows across the tick — a busy project's deposits share one row
  // and we don't want to hit Postgres once per deposit.
  const instances = new Map<string, PrivateChannelInstanceRow | null>();
  const projectRpcs = new Map<string, Promise<PrivateChannelProjectRpcClient>>();
  const loadInstance = async (id: string) => {
    if (instances.has(id)) {
      return instances.get(id) ?? null;
    }
    const row = await instanceRepo.getById(id);
    instances.set(id, row);
    return row;
  };
  const loadProjectRpc = (instance: PrivateChannelInstanceRow) => {
    const key = `${instance.organization_id}:${instance.project_id}`;
    const cached = projectRpcs.get(key);
    if (cached) return cached;
    const loaded = loadProjectRpcClient({
      env,
      organizationId: instance.organization_id,
      projectId: instance.project_id,
    });
    projectRpcs.set(key, loaded);
    return loaded;
  };

  const now = Date.now();

  // Submitted deposits bucketed by project RPC: every signature targeting the
  // same project shares one batched getSignatureStatuses call per tick instead
  // of paying one RPC round trip per row. Buckets stay well under the RPC's
  // 256-signature cap because MAX_PER_RUN bounds the whole tick.
  const buckets = new Map<
    string,
    { projectRpc: Promise<PrivateChannelProjectRpcClient>; deposits: PrivateChannelDepositRow[] }
  >();

  const reconcileSubmitted = async (
    deposit: PrivateChannelDepositRow,
    instance: PrivateChannelInstanceRow
  ): Promise<void> => {
    if (!deposit.signature) {
      await failIfStale(env, repo, deposit, now, "Deposit was submitted without a signature.");
      return;
    }
    const key = `${instance.organization_id}:${instance.project_id}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      const projectRpc = loadProjectRpc(instance);
      // The RPC client starts resolving during pass 1, but its rejection is
      // only awaited — inside a try/catch — in pass 2. Attach a no-op handler
      // now so a failed project lookup can't surface as an unhandled rejection
      // in the window before pass 2 runs (the API shuts down on those); the
      // same promise still re-raises when pass 2 awaits it.
      projectRpc.catch(() => {});
      bucket = { projectRpc, deposits: [] };
      buckets.set(key, bucket);
    }
    bucket.deposits.push(deposit);
  };

  // Pass 1 — local transitions (stale fails, CAS promotions) and bucketing; no
  // per-row RPC.
  for (const deposit of pending) {
    try {
      if (deposit.status === "pending" && !deposit.signature) {
        await failIfStale(env, repo, deposit, now, "Deposit was never broadcast.");
      } else if (deposit.status === "pending") {
        // The signature is persisted before the send, so a pending row that
        // carries one belongs to a request that died mid-send: the transaction
        // may be on chain. Promote it and let the submitted reconciliation ask
        // the chain, instead of failing a deposit that may have executed.
        if (!isStale(deposit, now)) {
          continue;
        }
        const promoted = await repo.updateDeposit({
          id: deposit.id,
          status: "submitted",
          expectedStatus: "pending",
        });
        if (promoted) {
          const instance = await loadInstance(promoted.instance_id);
          if (instance) {
            await reconcileSubmitted(promoted, instance);
          }
        }
      } else if (deposit.status === "submitted") {
        const instance = await loadInstance(deposit.instance_id);
        if (!instance) {
          // Instance is gone — nothing to reconcile against. Deposits without an
          // instance are stuck by definition; auto-fail once past the stale
          // window so a brief reconnect gap doesn't kill in-flight rows. Unlike
          // failIfStale this path is signature-agnostic — there's no chain we
          // can query, signed or not.
          await failStale(env, repo, deposit, now, "Deposit instance no longer connected.");
          continue;
        }
        await reconcileSubmitted(deposit, instance);
      }
      // `confirmed` intentionally has no transition here — see module docstring.
    } catch (err) {
      logReconcileError(deposit.id, deposit.status, err);
    }
  }

  // Pass 2 — one batched status read per project RPC, then per-row verdicts.
  await Promise.all(
    [...buckets.values()].map(async (bucket) => {
      let statuses: Array<SignatureStatusInfo | null>;
      try {
        // searchTransactionHistory because every caller of this is already past the
        // node's short recent-status cache: a submitted row is only polled on the
        // reconciler's cadence, and the signed-pending promotion reaches here
        // strictly AFTER STUCK_AFTER_MS. Without it an executed deposit reads null,
        // gets failed as "not found on chain", and the dashboard hands the caller a
        // fresh idempotency key for a deposit that already moved funds.
        statuses = await getSignatureStatuses(
          (await bucket.projectRpc).rpc,
          bucket.deposits.map((deposit) => deposit.signature as Signature),
          { searchTransactionHistory: true }
        );
      } catch (err) {
        getLogger().error(
          {
            deposits: bucket.deposits.length,
            error: err instanceof Error ? err.message : String(err),
          },
          "trackPendingDeposits: batched getSignatureStatuses failed"
        );
        return;
      }
      if (statuses.length !== bucket.deposits.length) {
        getLogger().error(
          { deposits: bucket.deposits.length, statuses: statuses.length },
          "trackPendingDeposits: getSignatureStatuses returned a mismatched batch"
        );
        return;
      }
      for (const [index, deposit] of bucket.deposits.entries()) {
        try {
          await applySubmittedVerdict(env, repo, deposit, statuses[index] ?? null, now);
        } catch (err) {
          logReconcileError(deposit.id, "submitted", err);
        }
      }
    })
  );
}

function logReconcileError(depositId: string, status: string, err: unknown): void {
  getLogger().error(
    {
      depositId,
      status,
      error: err instanceof Error ? err.message : String(err),
    },
    "trackPendingDeposits: failed to reconcile deposit"
  );
}

/** Fail a signature-less deposit that has been stuck past the threshold. */
async function failIfStale(
  env: Env,
  repo: PrivateChannelDepositRepository,
  deposit: PrivateChannelDepositRow,
  now: number,
  reason: string
): Promise<void> {
  if (deposit.signature) {
    return;
  }
  await failStale(env, repo, deposit, now, reason, { expectedSignatureAbsent: true });
}

/** Signature-agnostic stale fail. */
async function failStale(
  env: Env,
  repo: PrivateChannelDepositRepository,
  deposit: PrivateChannelDepositRow,
  now: number,
  reason: string,
  guard: { expectedSignatureAbsent?: boolean } = {}
): Promise<void> {
  if (!isStale(deposit, now)) {
    return;
  }
  const failed = await repo.updateDeposit({
    id: deposit.id,
    status: "failed",
    expectedSignatureAbsent: guard.expectedSignatureAbsent ?? false,
    failureReason: reason,
    expectedStatus: deposit.status,
  });
  if (failed) {
    await emitDepositEvent(env, failed, "transfer.deposit.failed", "failed", {
      failureReason: reason,
    });
  }
}

/** submitted → confirmed/failed by applying an already-fetched signature status. */
async function applySubmittedVerdict(
  env: Env,
  repo: PrivateChannelDepositRepository,
  deposit: PrivateChannelDepositRow,
  status: SignatureStatusInfo | null,
  now: number
): Promise<void> {
  if (!status) {
    // Not found on chain; if it's been a while, treat the tx as dropped.
    if (isStale(deposit, now)) {
      const reason = "Deposit transaction not found on chain.";
      const failed = await repo.updateDeposit({
        id: deposit.id,
        status: "failed",
        failureReason: reason,
        expectedStatus: "submitted",
      });
      if (failed) {
        await emitDepositEvent(env, failed, "transfer.deposit.failed", "failed", {
          failureReason: reason,
        });
      }
    }
    return;
  }

  if (status.err) {
    const reason = JSON.stringify(status.err);
    const failed = await repo.updateDeposit({
      id: deposit.id,
      status: "failed",
      failureReason: reason,
      expectedStatus: "submitted",
    });
    if (failed) {
      await emitDepositEvent(env, failed, "transfer.deposit.failed", "failed", {
        failureReason: reason,
      });
    }
    return;
  }

  if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
    const confirmed = await repo.updateDeposit({
      id: deposit.id,
      status: "confirmed",
      expectedStatus: "submitted",
    });
    if (confirmed) {
      await emitDepositEvent(env, confirmed, "transfer.deposit.confirmed", "confirmed", {
        signature: deposit.signature,
      });
    }
  }
}
