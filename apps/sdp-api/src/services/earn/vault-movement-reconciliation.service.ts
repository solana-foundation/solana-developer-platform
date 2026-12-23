import { supportsVaultProviderOrderWithdraw } from "@sdp/earn/capabilities";
import {
  type KaminoDepositReceipt,
  parseKaminoDepositReceipt,
  readKaminoDepositReceipt,
} from "@sdp/kamino/deposit-receipt";
import { createClusterRpc } from "@sdp/rpc/factory";
import { captureRpcReadSlots, readStamp, withReadFloor } from "@sdp/rpc/read-context";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  type ChainHeight,
  type FetchedTransaction,
  getChainHeight,
  getSignatureStatuses,
  getTransaction,
  getTransactionWithReceipt,
  proveExpiredAbsence,
  type SignatureStatusInfo,
  type SolanaRpc,
  tokenBalanceEvidence,
} from "@sdp/rpc/solana";
import { formatDecimalAmount, isDecimalString } from "@sdp/solana/amount";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { EARN_TERMINAL_MOVEMENT_STATUSES, isEarnVaultHoldingEmpty } from "@sdp/types/earn";
import type { EarnTransactionFailureCode } from "@sdp/types/operations";
import {
  EARN_PROVIDER_DEPOSIT_SETTLEMENT,
  earnProviderDepositSettlement,
} from "@sdp/types/provider-access";
import type { Signature } from "@solana/kit";
import { getDb } from "@/db/client";
import {
  createPostgresEarnMovementsRepository,
  type EarnMovementRow,
  type EarnPositionRow,
} from "@/db/repositories/earn-movements.repository";
import {
  EARN_RECOVERY_LEASE_SECONDS,
  earnObservationDelay,
  releaseEarnObservation,
  releaseEarnObservations,
  renewEarnObservation,
} from "@/db/repositories/earn-observation-claims";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { conflict } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { describeError, logEvent } from "@/runtime/money-path-events";
import {
  resolveRecordedVaultWithdrawClient,
  resolveVaultDirectClient,
} from "@/services/earn/execution-registry";
import { recordNetworkFee } from "@/services/earn/network-fees";
import {
  type UnsentTransactionVerdict,
  unsentVerdictsAtFinalized,
} from "@/services/earn/operation-observation-rpc";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { broadcastVaultTransaction } from "@/services/earn/vault-execution.service";
import { describeVaultSimulationError } from "@/services/earn/vault-simulation-error";
import type { Env } from "@/types/env";
import { custodyRecoverySignatures } from "./async-custody-observation";
import { shareBalanceBefore } from "./share-balance-before";
import {
  matchesEarnRecoveryTransaction,
  unchangedEarnRecoveryState,
} from "./vault-recovery-observation";
import { type WithdrawalCredit, withdrawalCredit } from "./withdrawal-credit";

type EarnMovementsLedger = ReturnType<typeof createPostgresEarnMovementsRepository>;

const TERMINAL_VAULT_MOVEMENT_STATUSES = new Set<string>(
  EARN_TERMINAL_MOVEMENT_STATUSES.vault_direct
);
const INTERACTIVE_RPC_TIMEOUT_MS = 2_000;
const RECOVERY_CONCURRENCY = 4;

/**
 * Coalesce concurrent reads for the same movement. This protects the RPC when
 * multiple dashboard tabs watch one signature at the same time. The entry is
 * removed as soon as the observation finishes, so the next client poll can see
 * a new chain commitment immediately.
 */
const inFlightReadThroughReconciliations = new Map<string, Promise<EarnMovementRow>>();

/**
 * Observe one already-scoped vault movement directly on Solana and project the
 * result through the ledger's guarded transition writer.
 *
 * This is the interactive fast path. It never rebroadcasts or expires an
 * unknown signature from a GET request. The scheduled reconciler remains the
 * durable recovery path for ambiguous broadcasts, expired blockhashes, closed
 * tabs, and RPC outages.
 *
 * RPC failure is deliberately fail-soft: the caller receives its last durable
 * row and keeps polling while the scheduled reconciler continues independently.
 */
export function reconcileEarnVaultMovementReadThrough(
  env: Env,
  movement: EarnMovementRow
): Promise<EarnMovementRow> {
  if (
    TERMINAL_VAULT_MOVEMENT_STATUSES.has(movement.status) ||
    movement.chain_finalized_at !== null
  ) {
    return Promise.resolve(movement);
  }

  const existing = inFlightReadThroughReconciliations.get(movement.id);
  if (existing) return resolveInteractiveObservation(existing, movement);

  const observation = observeEarnVaultMovement(env, movement).catch((error) => {
    getLogger().warn(
      { movementId: movement.id, signature: movement.signature, error },
      "earn vault reconciliation: interactive status read fell back to durable state"
    );
    return movement;
  });
  inFlightReadThroughReconciliations.set(movement.id, observation);
  void observation.finally(() => {
    if (inFlightReadThroughReconciliations.get(movement.id) === observation) {
      inFlightReadThroughReconciliations.delete(movement.id);
    }
  });
  return resolveInteractiveObservation(observation, movement);
}

/**
 * Keep an RPC outage from turning a status poll into a long request. The shared
 * observation remains alive and may still update the ledger; only this HTTP
 * response falls back to the last durable row after the interactive deadline.
 */
function resolveInteractiveObservation(
  observation: Promise<EarnMovementRow>,
  fallback: EarnMovementRow
): Promise<EarnMovementRow> {
  return new Promise((resolve) => {
    let answered = false;
    const timer = setTimeout(() => {
      answered = true;
      resolve(fallback);
    }, INTERACTIVE_RPC_TIMEOUT_MS);

    void observation.then((movement) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve(movement);
    });
  });
}

async function observeEarnVaultMovement(
  env: Env,
  movement: EarnMovementRow
): Promise<EarnMovementRow> {
  if (!movement.signature) {
    throw new Error(`Earn vault movement ${movement.id} is missing its transaction signature`);
  }

  // Rows are scoped to the caller before this read; one from another environment would be read on
  // the wrong cluster, so it falls back to the durable row instead.
  const { environment } = currentClusterScope();
  if (movement.environment !== environment) {
    throw new Error(
      `Earn vault movement ${movement.id} belongs to ${movement.environment}, not the ${environment} scope`
    );
  }
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const rpc = createClusterRpc({
    corroborateFinalizedReceipts: true,
    timeoutMs: INTERACTIVE_RPC_TIMEOUT_MS,
  });
  const [status] = await getSignatureStatuses(rpc, [movement.signature as Signature], {
    searchTransactionHistory: true,
    retryDelaysMs: [],
  });

  // A detail GET may observe and record chain truth, but it must not turn a read
  // into a rebroadcast or expiry decision. Passing no block height makes the
  // shared transition function leave an unknown signature for the durable job.
  await reconcileMovement(env, ledger, movement, status ?? null, {
    rpc,
    currentBlockHeight: null,
    unsentVerdict: null,
  });

  return (
    (await ledger.getMovementById({
      movementId: movement.id,
      organizationId: movement.organization_id,
    })) ?? movement
  );
}

/**
 * What one sweep tick did with the batch it claimed (PRO-1863). `settled` and
 * `failed` count transitions this tick ATTEMPTED, not steady state and not
 * transitions that provably landed: the ledger's guarded CAS decides that, and
 * `advanceTransaction` discards its result, so a row an overlapping tick or the
 * interactive read-through advanced first is still counted here. The read
 * failures are the counts that must make the tick read failed rather than ok.
 */
export interface EarnVaultReconciliationStats {
  claimed: number;
  skippedLeased: number;
  settled: number;
  failed: number;
  confirmed: number;
  /** Provider-order rows whose chain leg was recorded as finalized this tick. */
  finalized: number;
  resubmitted: number;
  unchanged: number;
  movementErrors: number;
  statusReadFailures: number;
  blockHeightReadFailures: number;
}

type MovementOutcome =
  | "settled"
  | "failed"
  | "confirmed"
  | "finalized"
  | "resubmitted"
  | "unchanged";

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function emptyStats(claimed: number): EarnVaultReconciliationStats {
  return {
    claimed,
    skippedLeased: 0,
    settled: 0,
    failed: 0,
    confirmed: 0,
    finalized: 0,
    resubmitted: 0,
    unchanged: 0,
    movementErrors: 0,
    statusReadFailures: 0,
    blockHeightReadFailures: 0,
  };
}

/**
 * Reconcile a batch the scheduled durable recovery job selected in the open
 * cluster scope's environment, against that environment's cluster. The sweep
 * runs once per environment (a `cluster` Cron Definition), so one cluster's RPC
 * outage never holds up the other's batch.
 */
export async function reconcileEarnVaultMovementBatch(
  env: Env,
  rows: EarnMovementRow[]
): Promise<EarnVaultReconciliationStats> {
  const stats = emptyStats(0);
  const db = getDb(env);
  const ledger = createPostgresEarnMovementsRepository(db);
  // Observing an unleased snapshot leaves the entire backlog available to the
  // fast worker. Only the four reducers ready to run acquire ownership below.
  const snapshot = await ledger.readRecoveryObservations(rows);
  stats.skippedLeased = snapshot.skippedLeased;
  rows = snapshot.rows;
  if (rows.length === 0) return stats;
  const { environment } = currentClusterScope();
  // SAFETY: these are vault_direct rows, whose signature `earn_movements_model_shape_check` (0062)
  // makes NOT NULL: the base58 signature SDP recorded from the transaction it signed.
  const signatures = rows.map((row) => row.signature as Signature);
  let rpc: SolanaRpc;
  let statuses: Array<SignatureStatusInfo | null>;
  try {
    rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
    statuses = await getSignatureStatuses(rpc, signatures, { searchTransactionHistory: true });
  } catch (error) {
    // The whole batch went unjudged: nothing settles this tick and the caller
    // must not report an ok tick (EARN-006). Structured so Loki can alert on
    // the event name rather than a log-line substring.
    logEvent("error", {
      event: "sdp_api_earn_vault_reconciliation_status_read_failed",
      environment,
      rows: rows.length,
      ...describeError(error),
      // describeError carries only the error NAME and code; without the message
      // the alert this event feeds fires with nothing to diagnose from.
      error_message: errorMessage(error),
    });
    stats.statusReadFailures = 1;
    stats.unchanged = rows.length;
    return stats;
  }

  // Only a null-status row that is NOT already confirmed can consume the
  // height: reconcileMovement short-circuits a confirmed row to "unchanged"
  // before ever reading it. A confirmed signature that has aged out of RPC
  // history is a permanent, expected member of the claim set (PRO-1716 plus
  // the claim query's reserved confirmed quota), so gating on the RPC answer
  // alone spent a discarded chain call every minute AND let its failure fail a
  // tick that had done its entire job. Gate the READ, so the failure
  // accounting below is correct by construction.
  const { providerSignatures, legacySignatures } = await custodyRecoverySignatures(
    env,
    rows.flatMap((row, index) =>
      statuses[index] == null && row.status !== "confirmed" && row.signature !== null
        ? [{ organizationId: row.organization_id, signature: row.signature }]
        : []
    )
  );
  const needsBlockHeight = rows.some(
    (row, index) =>
      (statuses[index] ?? null) === null &&
      row.status !== "confirmed" &&
      !providerSignatures.has(signatures[index])
  );
  let finalized: ChainHeight | null = null;
  if (needsBlockHeight) {
    try {
      finalized = await getChainHeight(rpc, "finalized");
    } catch (error) {
      // Unknown signatures cannot be rebroadcast or expired without a height,
      // so those rows are left for the next tick; the tick still must not
      // read ok, because the sweep could not do its recovery duty.
      logEvent("error", {
        event: "sdp_api_earn_vault_reconciliation_block_height_read_failed",
        environment,
        ...describeError(error),
        error_message: errorMessage(error),
      });
      stats.blockHeightReadFailures = 1;
    }
  }
  const expiry =
    finalized === null
      ? { statuses, unproven: new Set<number>() }
      : await proveExpiredMovements(
          rpc,
          environment,
          rows,
          signatures,
          statuses,
          finalized,
          providerSignatures
        );
  if (expiry.unproven.size > 0) stats.statusReadFailures = 1;
  const currentBlockHeight = finalized?.blockHeight ?? null;
  const unsent =
    finalized === null
      ? { verdicts: [], statuses: [], unreadable: false }
      : await proveUnsentMovements(
          environment,
          rows,
          signatures,
          expiry,
          finalized,
          providerSignatures
        );
  if (unsent.unreadable) stats.statusReadFailures = 1;

  const observations = new Map(
    rows.map((snapshot, index) => [
      snapshot.id,
      {
        snapshot,
        // A pool endpoint that holds the signature at the finalized floor answers for it when the
        // primary still misses, so the row records the finality that endpoint reports. Only a
        // finalized answer is used (`proveUnsentMovements`).
        status: expiry.statuses[index] ?? unsent.statuses[index] ?? null,
        observeOnly: legacySignatures.has(signatures[index]),
        currentBlockHeight:
          expiry.unproven.has(index) || providerSignatures.has(signatures[index])
            ? null
            : currentBlockHeight,
        unsentVerdict: unsent.verdicts[index] ?? null,
      },
    ])
  );
  for (let offset = 0; offset < rows.length; offset += RECOVERY_CONCURRENCY) {
    const selected = rows.slice(offset, offset + RECOVERY_CONCURRENCY);
    const claim = await ledger.claimRecoveryObservations(selected, EARN_RECOVERY_LEASE_SECONDS);
    stats.skippedLeased += selected.length - claim.rows.length;
    stats.claimed += claim.rows.length;
    try {
      const results = await mapSettledWithConcurrency(
        claim.rows,
        RECOVERY_CONCURRENCY,
        async (movement) => {
          let failed = false;
          try {
            const observation = observations.get(movement.id);
            if (
              observation === undefined ||
              !matchesEarnRecoveryTransaction(observation.snapshot, movement)
            ) {
              throw new Error(
                `Earn movement ${movement.id} changed signed identity before recovery`
              );
            }
            if (!(await renewEarnObservation(db, "movement", movement, claim.token))) {
              stats.unchanged += 1;
              return;
            }
            const outcome = await reconcileMovement(env, ledger, movement, observation.status, {
              rpc,
              // A previous miss cannot expire or resend a row that advanced while
              // awaiting its claim, including a newly recorded first absence.
              observeOnly: observation.observeOnly,
              ...(unchangedEarnRecoveryState(observation.snapshot, movement)
                ? {
                    currentBlockHeight: observation.currentBlockHeight,
                    unsentVerdict: observation.unsentVerdict,
                  }
                : { currentBlockHeight: null, unsentVerdict: null }),
            });
            if (outcome === "settled") stats.settled += 1;
            else if (outcome === "failed") stats.failed += 1;
            else if (outcome === "confirmed") stats.confirmed += 1;
            else if (outcome === "finalized") stats.finalized += 1;
            else if (outcome === "resubmitted") stats.resubmitted += 1;
            else stats.unchanged += 1;
          } catch (error) {
            failed = true;
            stats.movementErrors += 1;
            getLogger().error(
              { movementId: movement.id, signature: movement.signature, error },
              "earn vault reconciliation: movement remains unsettled"
            );
          } finally {
            await releaseEarnObservation(
              db,
              "movement",
              movement,
              claim.token,
              earnObservationDelay(movement.created_at, failed)
            );
          }
        }
      );
      for (const result of results) {
        if (result.status === "rejected") {
          stats.movementErrors += 1;
          getLogger().error(
            { error: result.reason },
            "earn vault reconciliation: observation lease release failed"
          );
        }
      }
    } finally {
      await releaseEarnObservations(db, "movement", claim.rows, claim.token, 5_000);
    }
  }
  return stats;
}

/**
 * Prove the absence of every expired row whose batch status was null (`proveExpiredAbsence`). A
 * row still awaits the chain while its batch status is null and it is not yet confirmed.
 *
 * @param rpc - The cluster's pool client.
 * @param environment - The environment the rows belong to, for the failure event.
 * @param rows - The selected snapshot rows.
 * @param signatures - Each row's signature, by index.
 * @param statuses - The batch statuses, by index.
 * @param finalized - The finalized height read and the slot it was read at.
 * @returns The statuses with every expired row's re-read applied, and the indexes of expired rows
 * whose re-read failed, which stay unjudged this tick.
 */
function proveExpiredMovements(
  rpc: SolanaRpc,
  environment: SdpEnvironment,
  rows: readonly EarnMovementRow[],
  signatures: readonly Signature[],
  statuses: ReadonlyArray<SignatureStatusInfo | null>,
  finalized: ChainHeight,
  providerSignatures: ReadonlySet<string>
): Promise<{ statuses: Array<SignatureStatusInfo | null>; unproven: Set<number> }> {
  return proveExpiredAbsence(
    rpc,
    rows,
    statuses,
    finalized,
    (row, index) => {
      const signature = signatures[index];
      const lastValidBlockHeight = row.last_valid_block_height;
      return signature !== undefined &&
        (statuses[index] ?? null) === null &&
        row.status !== "confirmed" &&
        !providerSignatures.has(signature) &&
        lastValidBlockHeight !== null
        ? { signature, lastValidBlockHeight: BigInt(lastValidBlockHeight) }
        : null;
    },
    (error, expired) => {
      logEvent("error", {
        event: "sdp_api_earn_vault_reconciliation_status_read_failed",
        environment,
        rows: expired,
        min_context_slot: finalized.absoluteSlot.toString(),
        ...describeError(error),
        error_message: errorMessage(error),
      });
    }
  );
}

/**
 * Prove unsent every expired row that already recorded one finalized miss and that the re-read at
 * the finalized slot still misses (`unsentVerdictsAtFinalized`): one floored status read per pool
 * endpoint for all of them. Only those rows can reach the expiry failure this tick; a row's first
 * miss needs no proof, since it only records the observation.
 *
 * @param environment - The environment the rows belong to.
 * @param rows - The selected snapshot rows.
 * @param signatures - Each row's signature, by index.
 * @param expiry - The re-read statuses and the rows whose re-read failed.
 * @param finalized - The finalized height read and the slot it was read at.
 * @returns Each row's verdict by index (`undefined` for rows not proven), and whether the read
 * failed or any endpoint could not answer, either of which leaves the affected rows pending.
 */
async function proveUnsentMovements(
  environment: SdpEnvironment,
  rows: readonly EarnMovementRow[],
  signatures: readonly Signature[],
  expiry: { statuses: ReadonlyArray<SignatureStatusInfo | null>; unproven: ReadonlySet<number> },
  finalized: ChainHeight,
  // Provider-owned rows never expire here, so their absence is never read.
  providerSignatures: ReadonlySet<string>
): Promise<{
  verdicts: Array<UnsentTransactionVerdict | undefined>;
  statuses: Array<SignatureStatusInfo | undefined>;
  unreadable: boolean;
}> {
  const candidates = rows.flatMap((row, index) => {
    const signature = signatures[index];
    const lastValidBlockHeight = row.last_valid_block_height;
    return signature !== undefined &&
      !providerSignatures.has(signature) &&
      !expiry.unproven.has(index) &&
      (expiry.statuses[index] ?? null) === null &&
      row.status !== "confirmed" &&
      row.unknown_signature_observed_at !== null &&
      lastValidBlockHeight !== null
      ? [{ index, signature, lastValidBlockHeight: BigInt(lastValidBlockHeight) }]
      : [];
  });
  const verdicts: Array<UnsentTransactionVerdict | undefined> = [];
  const statuses: Array<SignatureStatusInfo | undefined> = [];
  if (candidates.length === 0) return { verdicts, statuses, unreadable: false };
  try {
    const proven = await unsentVerdictsAtFinalized(environment, candidates, finalized);
    let unreadable = false;
    for (const [position, { index }] of candidates.entries()) {
      const proof = proven[position];
      if (proof === undefined) {
        throw new Error("Earn vault absence proof returned fewer verdicts than candidates");
      }
      verdicts[index] = proof.verdict;
      // Only finality moves the row. A confirmed row leaves this candidate set and the primary
      // may never serve it, so an earlier answer leaves the row submitted and read again here.
      if (proof.status?.confirmationStatus === "finalized") statuses[index] = proof.status;
      // An endpoint that failed or could not reach the floor leaves the row
      // pending, but the sweep still reports the failed history read.
      if (proof.unresolved) unreadable = true;
    }
    return { verdicts, statuses, unreadable };
  } catch (error) {
    logEvent("error", {
      event: "sdp_api_earn_vault_reconciliation_status_read_failed",
      environment,
      rows: candidates.length,
      min_context_slot: finalized.absoluteSlot.toString(),
      ...describeError(error),
      error_message: errorMessage(error),
    });
    return { verdicts, statuses, unreadable: true };
  }
}

interface ChainObservation {
  rpc: SolanaRpc;
  currentBlockHeight: bigint | null;
  /**
   * The every-endpoint absence proof for an expired row's second finalized miss, or null when this
   * observation may not expire the row. Only `expired` fails it.
   */
  unsentVerdict: UnsentTransactionVerdict | null;
  observeOnly?: boolean;
  /** An expiry check may already have fetched this movement's finalized receipt. */
  receipt?: FetchedTransaction;
  rawReceipt?: NonNullable<Awaited<ReturnType<typeof getTransactionWithReceipt>>>["response"];
  /** Fast observation leaves optional holding closure to normal live hydration. */
  observationTimeoutMs?: number;
}

/** Observe known chain truth without broadcasting or deciding expiry. */
export function observeEarnVaultMovementStatus(
  env: Env,
  movement: EarnMovementRow,
  status: SignatureStatusInfo | null,
  rpc: SolanaRpc
): Promise<MovementOutcome> {
  if (movement.environment !== currentClusterScope().environment) {
    throw new Error("Earn movement belongs to another observation environment");
  }
  return reconcileMovement(
    env,
    createPostgresEarnMovementsRepository(getDb(env)),
    movement,
    status,
    {
      rpc,
      currentBlockHeight: null,
      unsentVerdict: null,
      observationTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS,
    }
  );
}

async function reconcileFinalizedMovement(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  chain: ChainObservation
): Promise<MovementOutcome> {
  if (!chain.receipt) {
    const observed = await getTransactionWithReceipt(
      chain.rpc,
      movement.signature as Signature,
      "finalized"
    );
    if (!observed) return "unchanged";
    chain = { ...chain, receipt: observed.parsed, rawReceipt: observed.response };
  }
  const receipt = chain.receipt;
  if (!receipt?.executionResultKnown) return "unchanged";
  // The network charged for a landed failure too.
  await recordNetworkFee(
    env,
    { id: movement.request_id, organizationId: movement.organization_id },
    receipt
  );
  if (receipt.err !== null) {
    const verdict = describeVaultSimulationError(receipt.err);
    getLogger().warn(
      { movementId: movement.id, signature: movement.signature, raw: verdict.raw },
      "earn movement failed on chain"
    );
    await failMovement(ledger, movement, "TRANSACTION_FAILED", verdict.message);
    return "failed";
  }
  if (isKnownProviderOrderSettlement(env, movement)) {
    // The payment/share leg is irreversible, but Connect has not reported
    // economic completion. Preserve the movement's honest non-terminal
    // `confirmed` state and record chain finality as its own durable fact.
    // That marker removes the row from the chain queue without making the
    // position closable, scheduling payout repair, recognizing earnings, or
    // consuming the future confirmed -> finalized provider transition.
    const observedAt = new Date().toISOString();
    if (movement.status !== "confirmed") {
      await advanceTransaction(ledger, movement, {
        toStatus: "confirmed",
        confirmedAt: observedAt,
      });
    }
    await ledger.recordVaultMovementChainFinalization({
      movementId: movement.id,
      organizationId: movement.organization_id,
      observedAt,
    });
    return "finalized";
  }
  if (usesProviderOrderSettlement(env, movement)) {
    // An UNRECOGNIZED historical provider (or a clientless registry row):
    // its settlement semantics are unmeasurable, so fail closed — record
    // the commitment, never finality, and keep the row scheduled rather
    // than guess a settlement claim from registry drift.
    if (movement.status === "confirmed") return "unchanged";
    await advanceTransaction(ledger, movement, {
      toStatus: "confirmed",
      confirmedAt: new Date().toISOString(),
    });
    return "confirmed";
  }
  await settleMovement(env, ledger, movement, chain, receipt.slot);
  return "settled";
}

async function reconcileMovement(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  status: SignatureStatusInfo | null,
  chain: ChainObservation
): Promise<MovementOutcome> {
  if (status?.confirmationStatus === "finalized")
    return reconcileFinalizedMovement(env, ledger, movement, chain);
  if (status?.err) return "unchanged";
  if (status?.confirmationStatus === "confirmed") {
    if (movement.status === "confirmed") return "unchanged";
    await advanceTransaction(ledger, movement, {
      toStatus: "confirmed",
      confirmedAt: new Date().toISOString(),
    });
    return "confirmed";
  }
  if (status !== null) {
    return (await markSubmitted(ledger, movement)) ? "resubmitted" : "unchanged";
  }
  if (movement.status === "confirmed") return "unchanged";

  const signedTransaction = movement.signed_transaction;
  const lastValidBlockHeight = movement.last_valid_block_height;
  if (signedTransaction === null || lastValidBlockHeight === null) {
    throw new Error(
      `Earn vault movement ${movement.id} is missing the signed transaction it must be reconciled from`
    );
  }

  if (chain.currentBlockHeight === null) return "unchanged";
  // Provider-owned entries receive a null height in the shared recovery snapshot.
  if (
    chain.currentBlockHeight !== null &&
    chain.currentBlockHeight > BigInt(lastValidBlockHeight)
  ) {
    return reconcileExpiredMovement(env, ledger, movement, chain);
  }
  if (chain.observeOnly !== false) return "unchanged";
  await broadcastVaultTransaction({
    deadline: createVaultDeadline(),
    bytes: Uint8Array.from(Buffer.from(signedTransaction, "base64")),
  });
  await markSubmitted(ledger, movement);
  return "resubmitted";
}

async function reconcileExpiredMovement(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  chain: ChainObservation
): Promise<MovementOutcome> {
  // A timed-out broadcast can have landed while its durable row still says
  // requested. The status cache is not sufficient negative evidence: consult
  // finalized transaction history before closing either kind of intent.
  // A history outage throws and leaves the movement recoverable.
  const receipt = await getTransactionWithReceipt(
    chain.rpc,
    movement.signature as Signature,
    "finalized"
  );
  if (receipt) {
    const transaction = receipt.parsed;
    if (!transaction.executionResultKnown) {
      throw new Error(`Earn vault movement ${movement.id} has no historical execution result`);
    }
    return reconcileMovement(
      env,
      ledger,
      movement,
      {
        slot: transaction.slot,
        confirmations: null,
        err: null,
        confirmationStatus: "finalized",
      },
      { ...chain, receipt: transaction, rawReceipt: receipt.response }
    );
  }
  if (movement.unknown_signature_observed_at === null) {
    // Treat an uncertain requested broadcast as submitted before recording
    // the observation, using the existing guarded writer and schema. Neither
    // state proves absence from the chain; both get a later recovery tick.
    await markSubmitted(ledger, movement);
    await ledger.recordUnknownSignatureObservation({
      movementId: movement.id,
      organizationId: movement.organization_id,
    });
    return "unchanged";
  }
  // A second pooled miss is still not proof: one lagging or pruned endpoint can answer null for a
  // landed transaction. Fail only when every endpoint, read at the finalized slot past the expiry,
  // missed it with at least two distinct endpoints answering (`proveUnsentMovements`). An endpoint
  // that holds it reaches this function as the observed status instead; one that cannot answer or
  // answers alone leaves the row for a later tick.
  if (chain.unsentVerdict !== "expired") return "unchanged";
  await failMovement(
    ledger,
    movement,
    "TRANSACTION_EXPIRED",
    "Transaction blockhash expired before confirmation"
  );
  return "failed";
}

/**
 * Whether Solana finality records only the opening leg of a provider-managed
 * order rather than economic settlement, for a provider the CURRENT registry
 * knows. These are durable transaction semantics, not live route availability:
 * the historical resolver bypasses only rollout admission, so disabling new
 * Hastra DEX builds cannot change how an already-recorded withdrawal settles.
 *
 * The shared provider-order reconciler must correlate and authenticate delivery
 * before the settled surface can close one of these rows. Source-chain
 * finalization never does.
 */
function isKnownProviderOrderSettlement(env: Env, movement: EarnMovementRow): boolean {
  if (movement.direction === "deposit") {
    return (
      Object.hasOwn(EARN_PROVIDER_DEPOSIT_SETTLEMENT, movement.provider) &&
      earnProviderDepositSettlement(movement.provider) === "provider_order"
    );
  }
  const client = resolveRecordedVaultWithdrawClient(env, movement.provider, createVaultDeadline());
  return client !== null && supportsVaultProviderOrderWithdraw(client);
}

/**
 * Whether Solana finality records only the opening leg of a provider-managed
 * order rather than economic settlement — INCLUDING the fail-closed answer for
 * a provider the registry does not recognize.
 *
 * Withdrawals follow the ungated builder capability that produced their
 * transaction. An unrecognized or catalogue-only historical provider stays
 * non-terminal: atomicity is a positive settlement claim and must never be
 * inferred from registry or feature-flag drift.
 */
function usesProviderOrderSettlement(env: Env, movement: EarnMovementRow): boolean {
  if (movement.direction === "deposit") {
    return earnProviderDepositSettlement(movement.provider) === "provider_order";
  }
  const client = resolveRecordedVaultWithdrawClient(env, movement.provider, createVaultDeadline());
  return client === null || supportsVaultProviderOrderWithdraw(client);
}

/**
 * Consume an already verified receipt in the transaction that inserts the movement.
 * No RPC runs under the ledger locks. Payout and Kamino receipt repair can fill
 * missing amounts later, but a provider order still needs proof of delivery.
 */
export async function recordVerifiedVaultMovement(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  delivery?: { depositReceipt: KaminoDepositReceipt } | { sharesOut: string } | WithdrawalCredit,
  receiptSlot?: string
): Promise<EarnMovementRow> {
  const identity = { movementId: movement.id, organizationId: movement.organization_id };
  const observedAt = new Date().toISOString();
  const providerOrder = usesProviderOrderSettlement(env, movement);
  const advanced = await ledger.advanceVaultMovement({
    ...identity,
    toStatus: providerOrder ? "confirmed" : "finalized",
    confirmedAt: observedAt,
    settledAt: providerOrder ? undefined : observedAt,
    ...delivery,
    receiptSlot: providerOrder ? undefined : receiptSlot,
  });
  if (advanced === null) throw conflict("Verified vault movement changed before settlement");
  if (!providerOrder) return advanced;
  const recorded = await ledger.recordVaultMovementChainFinalization({ ...identity, observedAt });
  if (recorded === null) throw conflict("Could not record provider order chain finality");
  return recorded;
}

async function markSubmitted(
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow
): Promise<boolean> {
  if (movement.status !== "requested") return false;
  await advanceTransaction(ledger, movement, { toStatus: "submitted" });
  return true;
}

async function failMovement(
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  failureCode: EarnTransactionFailureCode,
  failureReason: string
): Promise<void> {
  await advanceTransaction(ledger, movement, { toStatus: "failed", failureCode, failureReason });
}

async function advanceTransaction(
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  change: {
    toStatus: string;
    failureCode?: EarnTransactionFailureCode;
    failureReason?: string;
    confirmedAt?: string;
    settledAt?: string;
  }
): Promise<void> {
  await ledger.advanceVaultMovement({
    movementId: movement.id,
    organizationId: movement.organization_id,
    ...change,
  });
}

/**
 * Finalize one movement and record what settlement means for the holding.
 *
 * Observe delivered shares or payout from the landed transaction. Missing
 * evidence withholds earnings without blocking finalization. Only the writer
 * winning the guarded update checks for an empty holding.
 */
async function settleMovement(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  chain: ChainObservation,
  slot: bigint
): Promise<void> {
  const position = await ledger.getPositionById({
    organizationId: movement.organization_id,
    environment: movement.environment,
    positionId: movement.position_id,
  });
  const kaminoDeposit = movement.direction === "deposit" && movement.provider === "kamino";
  const credit =
    position && !kaminoDeposit ? await observeMovementCredit(env, chain, movement, position) : null;
  const depositReceipt =
    position && kaminoDeposit
      ? await observeKaminoDepositReceipt(
          chain.rpc,
          movement,
          position,
          chain.observationTimeoutMs,
          chain.rawReceipt
        )
      : null;

  const observedAt = new Date().toISOString();
  const settled = await ledger.advanceVaultMovement({
    movementId: movement.id,
    organizationId: movement.organization_id,
    toStatus: "finalized",
    confirmedAt: observedAt,
    settledAt: observedAt,
    ...(movement.direction === "withdrawal"
      ? { tokenAmountSettled: credit?.amount, payoutSwapSettled: credit?.payoutSwapSettled }
      : credit && { sharesOut: credit.amount }),
    ...(depositReceipt ? { depositReceipt } : {}),
    receiptSlot: slot.toString(),
    sharesBefore: credit?.sharesBefore,
  });
  // Bounded observation leaves empty-position closure to the next hydrated
  // position read, which verifies live shares without another fast-lane RPC.
  if (
    settled &&
    position &&
    movement.direction === "withdrawal" &&
    chain.observationTimeoutMs === undefined
  ) {
    await closePositionIfEmpty(env, ledger, settled, position);
  }
}

async function observeKaminoDepositReceipt(
  rpc: SolanaRpc,
  movement: EarnMovementRow,
  position: EarnPositionRow,
  timeoutMs?: number,
  observed?: ChainObservation["rawReceipt"]
): Promise<KaminoDepositReceipt | null> {
  const owner = position.owner_address ?? movement.source_address;
  if (
    !movement.signature ||
    !owner ||
    !position.vault_address ||
    !position.token_mint ||
    !position.share_mint ||
    movement.vault_address !== position.vault_address ||
    movement.denomination !== position.token_mint
  )
    return null;
  try {
    const receiptInput = {
      signature: movement.signature,
      owner,
      vault: position.vault_address,
      tokenMint: position.token_mint,
      shareMint: position.share_mint,
      requestedAmount: movement.amount_requested,
    };
    if (observed)
      return parseKaminoDepositReceipt(observed, currentClusterScope().cluster, receiptInput);
    return await createVaultDeadline(timeoutMs).run("Deposit receipt observation", () =>
      readKaminoDepositReceipt({ cluster: currentClusterScope().cluster, rpc }, receiptInput)
    );
  } catch (error) {
    getLogger().warn(
      { movementId: movement.id, signature: movement.signature, error: errorMessage(error) },
      "earn vault reconciliation: Kamino deposit receipt not observed"
    );
    return null;
  }
}

/**
 * Repair historical deposits, async custody completions and missed reads.
 * A fixed-input receipt proves only shares. Kamino also needs the actual
 * debit from its vault instruction. Provider orders use their own delivery.
 */
export async function repairUnvaluedDeposits(
  env: Env,
  { limit = 25, now = Date.now() }: { limit?: number; now?: number } = {}
): Promise<WithdrawalPayoutRepairStats> {
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const { environment } = currentClusterScope();
  const movements = await ledger.claimUnvaluedDeposits({
    environment,
    limit,
    retryBefore: new Date(now - WITHDRAWAL_PAYOUT_REPAIR_RETRY_MS).toISOString(),
  });
  const stats = { claimed: movements.length, repaired: 0, unobserved: 0, errors: 0 };
  if (movements.length === 0) return stats;
  let rpc: SolanaRpc;
  try {
    rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  } catch (error) {
    stats.errors += movements.length;
    getLogger().error({ error, environment }, "earn deposit repair: no RPC for the cluster");
    return stats;
  }
  for (const movement of movements) {
    try {
      const position = await ledger.getPositionById({
        organizationId: movement.organization_id,
        environment: movement.environment,
        positionId: movement.position_id,
      });
      const identity = { movementId: movement.id, organizationId: movement.organization_id };
      if (!position) {
        stats.unobserved += 1;
      } else if (movement.provider === "kamino") {
        const receipt = await observeKaminoDepositReceipt(rpc, movement, position);
        if (!receipt) stats.unobserved += 1;
        else if (await ledger.recordKaminoDepositReceipt({ ...identity, ...receipt }))
          stats.repaired += 1;
      } else {
        const credit = await observeMovementCredit(env, { rpc }, movement, position);
        if (!credit) stats.unobserved += 1;
        else if (
          await ledger.recordDepositShares({
            ...identity,
            sharesOut: credit.amount,
            receiptSlot: credit.receiptSlot,
            sharesBefore: credit.sharesBefore,
          })
        )
          stats.repaired += 1;
      }
    } catch (error) {
      stats.errors += 1;
      getLogger().error(
        { movementId: movement.id, error: errorMessage(error) },
        "earn deposit receipt repair failed"
      );
    }
  }
  return stats;
}

/**
 * The wallet a withdrawal paid out to, as recorded at intent: the owner's
 * address on an owner-signed row, the custody wallet's public key on an
 * SDP-signed row (both write it as `destination_address`).
 */
function withdrawalReceiver(movement: EarnMovementRow): string | null {
  return movement.destination_address ?? movement.owner_address;
}

/**
 * An observed credit: shares for a deposit, the deposit token for a withdrawal,
 * plus what a withdrawal's payout swap delivered.
 */
interface MovementCredit {
  receiptSlot: string;
  sharesBefore?: string;
  amount: string;
  payoutSwapSettled?: string | null;
}

/** A leg's change, or null when the receipt can't show it. */
function deliveredDelta(evidence: ReturnType<typeof tokenBalanceEvidence>) {
  return "reason" in evidence ? null : evidence.delta;
}

/**
 * A fixed-input deposit credits shares, a withdrawal credits the deposit
 * token. Count only a proven positive change at the mint's own decimals.
 */
async function observeMovementCredit(
  env: Env,
  {
    rpc,
    receipt,
    observationTimeoutMs,
  }: Pick<ChainObservation, "rpc" | "receipt" | "observationTimeoutMs">,
  movement: EarnMovementRow,
  position: EarnPositionRow
): Promise<MovementCredit | null> {
  const deposit = movement.direction === "deposit";
  const receiver = deposit
    ? (position.owner_address ?? movement.source_address)
    : withdrawalReceiver(movement);
  const tokenMint = deposit ? position.share_mint : position.token_mint;
  if (!movement.signature || !receiver || !tokenMint) return null;
  try {
    // SAFETY: the ledger stores the signed transaction's signature as text.
    const signature = movement.signature as Signature;
    const transaction =
      receipt ??
      (await createVaultDeadline(observationTimeoutMs).run("Movement credit observation", () =>
        getTransaction(rpc, signature, "finalized")
      ));
    if (!transaction?.executionResultKnown || transaction.err !== null) return null;
    // Settlement recorded its own receipt. A repair can still date that fee.
    if (receipt === undefined)
      await recordNetworkFee(
        env,
        { id: movement.request_id, organizationId: movement.organization_id },
        transaction
      );
    const evidence = tokenBalanceEvidence(transaction, { mint: tokenMint, owner: receiver });
    if ("reason" in evidence) {
      getLogger().warn(
        { movementId: movement.id, signature: movement.signature, reason: evidence.reason },
        "earn vault reconciliation: movement credit not observed"
      );
      return null;
    }
    const { delta } = evidence;
    if (deposit) {
      if (!delta || delta.baseUnits <= 0n) return null;
      const amount = formatDecimalAmount(delta.baseUnits, delta.decimals);
      return {
        amount,
        receiptSlot: transaction.slot.toString(),
        sharesBefore: shareBalanceBefore(
          transaction,
          movement.provider,
          receiver,
          position.share_mint,
          movement.direction,
          amount
        ),
      };
    }
    const payoutSwap =
      movement.payout_swap_mint == null || movement.payout_swap_input == null
        ? null
        : {
            input: movement.payout_swap_input,
            delivered: deliveredDelta(
              tokenBalanceEvidence(transaction, {
                mint: movement.payout_swap_mint,
                owner: receiver,
              })
            ),
          };
    const credit = withdrawalCredit(delta, payoutSwap);
    return (
      credit && {
        amount: credit.tokenAmountSettled,
        payoutSwapSettled: credit.payoutSwapSettled,
        receiptSlot: transaction.slot.toString(),
        sharesBefore: shareBalanceBefore(
          transaction,
          movement.provider,
          receiver,
          position.share_mint,
          movement.direction,
          movement.amount_requested
        ),
      }
    );
  } catch (error) {
    getLogger().warn(
      { movementId: movement.id, signature: movement.signature, error: errorMessage(error) },
      "earn vault reconciliation: movement credit not observed"
    );
    return null;
  }
}

/**
 * After a finalized withdrawal, read the holding's live balance for exactly
 * this vault and owner and stamp `closed_at` when it is zero. The same identity
 * checks the position hydration applies (owner, cluster, vault, both mints)
 * guard the read, so a foreign snapshot can never close somebody's position.
 * An unreadable or unversioned balance leaves the row open for hydration.
 * A tracked holding closes only with a durable zero for later deposit periods.
 */
async function closePositionIfEmpty(
  env: Env,
  ledger: EarnMovementsLedger,
  movement: EarnMovementRow,
  position: EarnPositionRow
): Promise<void> {
  const owner = position.owner_address ?? withdrawalReceiver(movement);
  const vault = position.vault_address;
  if (!owner || !vault || !position.token_mint || !position.share_mint) return;
  try {
    const client = resolveVaultDirectClient(env, movement.provider, createVaultDeadline());
    if (!client) return;
    const { cluster } = currentClusterScope();
    const readStartedAt = new Date().toISOString();
    // A close decision never reuses a provider request sent before this one.
    const { value: snapshots, slots } = await captureRpcReadSlots(() =>
      withReadFloor(readStamp(), () =>
        client.readVaultPositions(
          { env, environment: movement.environment },
          { owner, providerReferences: [vault] }
        )
      )
    );
    const snapshot = snapshots.find(
      (candidate) =>
        candidate.providerReference === vault &&
        candidate.owner === owner &&
        candidate.cluster === cluster &&
        candidate.tokenMint === position.token_mint &&
        candidate.shareMint === position.share_mint
    );
    if (
      !slots ||
      !snapshot ||
      !isDecimalString(snapshot.shares) ||
      !isEarnVaultHoldingEmpty(snapshot)
    ) {
      return;
    }
    // `position` was read before the payout observation and the finalize, so
    // its `updated_at` bounds this close: a deposit that landed since bumped it
    // and the repository refuses the stale snapshot.
    await ledger.closeVaultPositionIfEmpty({
      positionId: position.id,
      organizationId: movement.organization_id,
      observedUpdatedAt: position.updated_at,
      oldestSlot: slots.oldest,
      zero: {
        readStartedAt,
        observedAt: new Date().toISOString(),
        newestSlot: slots.newest,
        intermediateMint: snapshot.parIntermediate?.mint ?? null,
      },
    });
  } catch (error) {
    getLogger().warn(
      { movementId: movement.id, positionId: position.id, error: errorMessage(error) },
      "earn vault reconciliation: post-exit balance not observed"
    );
  }
}

/** How far back the payout repair looks: RPC transaction history is finite. */
const WITHDRAWAL_PAYOUT_REPAIR_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000;
/** Minimum spacing between two repair attempts on the same movement. */
const WITHDRAWAL_PAYOUT_REPAIR_RETRY_MS = 15 * 60 * 1_000;
const WITHDRAWAL_PAYOUT_REPAIR_BATCH_SIZE = 25;

export interface WithdrawalPayoutRepairStats {
  claimed: number;
  repaired: number;
  /** Claimed rows whose payout still could not be observed; retried later. */
  unobserved: number;
  /** Rows whose repair threw (database or lookup failure), counted as tick failures. */
  errors: number;
}

/**
 * Second chance for a withdrawal payout the settlement could not observe.
 *
 * `settleMovement` finalizes a withdrawal even when `getTransaction` fails,
 * because the chain outcome is known and finalization must not wait on a
 * flaky history read. Without this pass that one failed read would leave
 * `token_amount_settled` NULL forever: `totalWithdrawn` understated and
 * `earned` withheld as `withdrawals_not_valued`. Runs every sweep tick over a
 * bounded, retry-spaced claim of unvalued finalized withdrawals inside the RPC
 * history window; a row older than the window stays NULL and keeps reporting
 * the honest reason. Idempotent by construction: the write refuses a row that
 * is already valued. Claims only the open cluster scope's environment.
 */
export async function repairUnvaluedWithdrawalPayouts(
  env: Env,
  {
    limit = WITHDRAWAL_PAYOUT_REPAIR_BATCH_SIZE,
    now = Date.now(),
  }: { limit?: number; now?: number } = {}
): Promise<WithdrawalPayoutRepairStats> {
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const { environment } = currentClusterScope();
  const movements = await ledger.claimUnvaluedWithdrawalPayouts({
    environment,
    limit,
    settledAfter: new Date(now - WITHDRAWAL_PAYOUT_REPAIR_WINDOW_MS).toISOString(),
    retryBefore: new Date(now - WITHDRAWAL_PAYOUT_REPAIR_RETRY_MS).toISOString(),
  });
  const stats: WithdrawalPayoutRepairStats = {
    claimed: movements.length,
    repaired: 0,
    unobserved: 0,
    errors: 0,
  };
  if (movements.length === 0) return stats;
  let rpc: SolanaRpc;
  try {
    rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  } catch (error) {
    stats.errors += movements.length;
    getLogger().error(
      { error, environment },
      "earn vault reconciliation: withdrawal payout repair has no RPC for the cluster"
    );
    return stats;
  }
  for (const movement of movements) {
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- reconciliation pacing is intentional.
      const position = await ledger.getPositionById({
        organizationId: movement.organization_id,
        environment: movement.environment,
        positionId: movement.position_id,
      });
      const payout = position
        ? await observeMovementCredit(env, { rpc }, movement, position)
        : null;
      if (payout === null) {
        stats.unobserved += 1;
        continue;
      }
      const recorded = await ledger.recordWithdrawalPayout({
        movementId: movement.id,
        organizationId: movement.organization_id,
        tokenAmountSettled: payout.amount,
        receiptSlot: payout.receiptSlot,
        sharesBefore: payout.sharesBefore,
        payoutSwapSettled: payout.payoutSwapSettled ?? null,
      });
      if (recorded) stats.repaired += 1;
    } catch (error) {
      stats.errors += 1;
      getLogger().error(
        { movementId: movement.id, error: errorMessage(error) },
        "earn vault reconciliation: withdrawal payout repair failed"
      );
    }
  }
  return stats;
}
