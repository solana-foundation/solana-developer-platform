import type {
  EarnVaultParRedemptionLifecycleEvent,
  EarnVaultParRedemptionProvider,
  EarnVaultParRedemptionRequestLookup,
  EarnVaultQueuedWithdrawalLifecycleEvent,
  EarnVaultQueuedWithdrawalReceipt,
  EarnVaultQueuedWithdrawalRequestLookup,
  EarnVaultQueuedWithdrawProvider,
} from "@sdp/earn/types";
import { RpcTimeoutError, RpcUnavailableError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  type ChainHeight,
  getChainHeight,
  getSignatureStatuses,
  proveExpiredAbsence,
  type SignatureStatusInfo,
  type SolanaRpc,
  singleTokenBalanceBefore,
  toParsedTokenBalance,
} from "@sdp/rpc/solana";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { compareDecimalAmounts, formatDecimalAmount } from "@sdp/solana/amount";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { earnProviderUsesSingleShareAccount } from "@sdp/types/provider-access";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { address, type Signature, signature as transactionSignature } from "@solana/kit";
import { getDb } from "@/db/client";
import {
  EARN_RECOVERY_LEASE_SECONDS,
  earnObservationDelay,
  releaseEarnObservation,
  releaseEarnObservations,
  renewEarnObservation,
} from "@/db/repositories/earn-observation-claims";
import {
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnVaultWithdrawalRequestActionRow,
  type EarnVaultWithdrawalRequestRow,
  type EarnVaultWithdrawalRequestsRepository,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { asyncCustodySignatures } from "@/services/custody/signing/async-transaction-receipt";
import {
  resolveVaultParRedemptionClient,
  resolveVaultQueuedWithdrawClient,
} from "@/services/earn/execution-registry";
import { recordNetworkFee } from "@/services/earn/network-fees";
import { epochSecondsIso } from "@/services/earn/provider-lifecycle-time";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import { broadcastVaultTransaction } from "@/services/earn/vault-execution.service";
import {
  matchesEarnRecoveryTransaction,
  unchangedEarnRecoveryState,
} from "@/services/earn/vault-recovery-observation";
import type { Env } from "@/types/env";
import { custodyRecoverySignatures, legacyCustodySignatures } from "./async-custody-observation";

const ACTION_BATCH_SIZE = 128;
const ACTION_RECOVERY_CONCURRENCY = 4;
const REQUEST_BATCH_SIZE = 128;
const OPEN_REQUEST_POLL_MS = 60_000;
const PENDING_REQUEST_MAX_POLL_MS = 15 * 60_000;
const CLOSING_HISTORY_PAGE_SIZE = 1_000;
const CLOSING_HISTORY_MAX_PAGES = 10;
const CLOSING_HISTORY_LOOKUP_CONCURRENCY = 8;
/** Clock skew allowed between SDP and the chain. A closed redemption address rests longer. */
const CREATION_CLOCK_SKEW_SECONDS = 60;
/** How long one redemption history check may take, every read it makes included. */
const REDEMPTION_CYCLE_TIMEOUT_MS = 2_000;
/** The signatures one check reads. Past them the answer stays unknown. */
const REDEMPTION_HISTORY_PAGE_SIZE = 16;

type QueueLedger = EarnVaultWithdrawalRequestsRepository;
type RequestedLifecycleEvent = Extract<
  EarnVaultQueuedWithdrawalLifecycleEvent,
  { kind: "withdrawalRequested" }
>;
type ClosingLifecycleEvent = Extract<
  EarnVaultQueuedWithdrawalLifecycleEvent,
  { kind: "withdrawalCancelled" | "withdrawalFulfilled" }
>;
type ClosingParLifecycleEvent = Extract<
  EarnVaultParRedemptionLifecycleEvent,
  { kind: "redemptionCancelled" | "redemptionFulfilled" }
>;
type ParLifecycleContext = Pick<
  EarnVaultWithdrawalRequestRow,
  | "id"
  | "environment"
  | "vault_address"
  | "request_address"
  | "creation_signature"
  | "share_decimals"
  | "asset_decimals"
>;

interface ClosingEventObservation {
  signature: string;
  slot?: string;
  event: ClosingLifecycleEvent;
}

interface ClosingParEventObservation {
  signature: string;
  slot?: string;
  event: ClosingParLifecycleEvent;
}

interface QueueReconciliationStats {
  actionsClaimed: number;
  skippedLeased: number;
  actionsAdvanced: number;
  actionsFailed: number;
  actionsRebroadcast: number;
  requestsClaimed: number;
  requestsAdvanced: number;
  requestsClosedUnknown: number;
  errors: number;
}

interface RawTransactionResponse {
  slot?: bigint | number;
  blockTime?: bigint | number | null;
  transaction: EarnVaultQueuedWithdrawalReceipt["transaction"];
  meta: EarnVaultQueuedWithdrawalReceipt["meta"] | null;
}

interface RawSignatureInfo {
  signature: string;
  err: unknown | null;
}

type HistoryRpc = Pick<SolanaRpc, "getTransaction" | "getSignaturesForAddress">;

function describeError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function emptyStats(actions: number, requests: number): QueueReconciliationStats {
  return {
    actionsClaimed: actions,
    skippedLeased: 0,
    actionsAdvanced: 0,
    actionsFailed: 0,
    actionsRebroadcast: 0,
    requestsClaimed: requests,
    requestsAdvanced: 0,
    requestsClosedUnknown: 0,
    errors: 0,
  };
}

/** Whether an action still waits on the chain: its batch status is null and it is not confirmed. */
function awaitsChain(
  row: EarnVaultWithdrawalRequestActionRow,
  status: SignatureStatusInfo | null | undefined
): boolean {
  return status === null && (row.status === "requested" || row.status === "submitted");
}

/**
 * Prove the absence of every action whose blockhash the finalized height shows expired while its
 * batch status was null, by re-reading those statuses at the height's slot
 * (`reReadExpiredStatuses`), before any expired request or cancel recovery runs.
 *
 * @param rpc - The cluster's pool client.
 * @param environment - The environment the actions belong to, for the failure log.
 * @param rows - The selected snapshot actions.
 * @param statuses - The batch statuses, by index.
 * @param height - The finalized height read and the slot it was read at.
 * @returns The statuses with every expired action's re-read applied, and the indexes of expired
 * actions whose re-read failed, which stay unjudged this tick.
 */
function proveExpiredActions(
  rpc: SolanaRpc,
  environment: SdpEnvironment,
  rows: readonly EarnVaultWithdrawalRequestActionRow[],
  statuses: ReadonlyArray<SignatureStatusInfo | null>,
  height: ChainHeight,
  providerSignatures: ReadonlySet<string>
): Promise<{ statuses: Array<SignatureStatusInfo | null>; unproven: Set<number> }> {
  return proveExpiredAbsence(
    rpc,
    rows,
    statuses,
    height,
    (row, index) =>
      awaitsChain(row, statuses[index]) && !providerSignatures.has(row.signature)
        ? {
            // SAFETY: an action row stores the base58 signature of the owner-signed transaction
            // SDP verified at submit, the same value the batch status read sent.
            signature: row.signature as Signature,
            lastValidBlockHeight: BigInt(row.last_valid_block_height),
          }
        : null,
    (error, expired) => {
      getLogger().error(
        { environment, actions: expired, error },
        "earn queued withdrawal reconciliation: expired signatures unreadable at the height's slot"
      );
    }
  );
}

/**
 * Read the finalized height a batch's actions are judged against, once and only when one of them
 * still waits on the chain, then prove each expired action's absence at that height's slot.
 *
 * @param rpc - The cluster's pool client.
 * @param environment - The environment the actions belong to, for the failure logs.
 * @param rows - The selected snapshot actions.
 * @param statuses - The batch statuses, by index.
 * @param stats - The tick's stats; an unreadable height or re-read counts as an error.
 * @returns The statuses with every expired action's re-read applied, and the height each action is
 * judged against: none when the height is unreadable, or for an expired action whose absence could
 * not be proven, so this tick neither rebroadcasts, expires nor recovers it.
 */
async function readActionExpiry(
  rpc: SolanaRpc,
  environment: SdpEnvironment,
  rows: readonly EarnVaultWithdrawalRequestActionRow[],
  statuses: Array<SignatureStatusInfo | null>,
  stats: QueueReconciliationStats,
  providerSignatures: ReadonlySet<string>
): Promise<{
  statuses: Array<SignatureStatusInfo | null>;
  heightFor: (index: number) => bigint | null;
}> {
  const unjudged = { statuses, heightFor: () => null };
  if (
    !rows.some(
      (row, index) => awaitsChain(row, statuses[index]) && !providerSignatures.has(row.signature)
    )
  )
    return unjudged;
  let height: ChainHeight;
  try {
    height = await getChainHeight(rpc, "finalized");
  } catch (error) {
    stats.errors += 1;
    getLogger().error(
      { environment, error },
      "earn queued withdrawal reconciliation: block height unreadable"
    );
    return unjudged;
  }
  const expiry = await proveExpiredActions(
    rpc,
    environment,
    rows,
    statuses,
    height,
    providerSignatures
  );
  if (expiry.unproven.size > 0) stats.errors += 1;
  return {
    statuses: expiry.statuses,
    heightFor: (index) =>
      expiry.unproven.has(index) || providerSignatures.has(rows[index].signature)
        ? null
        : height.blockHeight,
  };
}

/**
 * Release expired unsigned-build reservations without deleting recovery
 * metadata. A wallet may already have broadcast its transaction independently.
 * Only the build's own cluster can prove its blockhash expired.
 *
 * @param ledger - The two queue repository reads and writes the cleanup uses.
 */
export async function cleanupAbandonedWalletBuilds(
  ledger: Pick<QueueLedger, "hasUnconsumedWalletBuilds" | "cleanupExpiredWalletBuilds">
): Promise<void> {
  const { environment } = currentClusterScope();
  try {
    if (!(await ledger.hasUnconsumedWalletBuilds({ environment }))) return;
    const height = await createClusterRpc({ corroborateFinalizedReceipts: true })
      .getBlockHeight({ commitment: "finalized" })
      .send();
    await ledger.cleanupExpiredWalletBuilds({
      environment,
      currentBlockHeight: height.toString(),
    });
  } catch (error) {
    getLogger().warn(
      { environment, error },
      "earn queued withdrawal reconciliation: abandoned-build cleanup deferred"
    );
  }
}

/**
 * Reconcile both layers of a queued withdrawal:
 *
 * - owner-signed request/cancel transaction finality; and
 * - the long-lived queue PDA, including provider-solver fulfillment.
 *
 * A closed PDA is never guessed terminal. Its finalized address history must
 * contain a matching provider-authenticated lifecycle event before SDP records
 * fulfilled or cancelled; otherwise the durable state remains
 * `closed_or_unknown` and is retried on the next sweep.
 *
 * Runs inside the vault sweep's cluster scope, once per environment: every
 * claim and cleanup selects only the scope's environment, and its rows are read
 * on the scope's cluster.
 */
export async function reconcileEarnVaultQueuedWithdrawals(env: Env): Promise<void> {
  const ledger = createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
  const { environment } = currentClusterScope();
  await ledger.cleanupExpiredReservations({ environment });
  await cleanupAbandonedWalletBuilds(ledger);
  const actions = await ledger.claimUnsettledActions({ environment, limit: ACTION_BATCH_SIZE });
  const stats = emptyStats(0, 0);
  await reconcileActions(env, ledger, actions, stats);

  stats.requestsClaimed = await visitOpenRequestsJustInTime(
    ledger,
    REQUEST_BATCH_SIZE,
    async (request) => {
      try {
        const outcome = await reconcileRequest(env, ledger, request);
        if (outcome === "advanced") stats.requestsAdvanced += 1;
        else if (outcome === "closedUnknown") stats.requestsClosedUnknown += 1;
      } catch (error) {
        stats.errors += 1;
        await ledger.recordIndexError({
          withdrawalRequestId: request.id,
          error: describeError(error),
          retryAt: new Date(Date.now() + OPEN_REQUEST_POLL_MS).toISOString(),
        });
        getLogger().error(
          { requestId: request.id, requestAddress: request.request_address, error },
          "earn queued withdrawal reconciliation: request remains unresolved"
        );
      }
    }
  );

  logEvent(stats.errors > 0 ? "error" : "info", {
    event: "sdp_api_earn_vault_queued_withdrawal_reconciliation_tick",
    environment,
    actions_claimed: stats.actionsClaimed,
    skipped_leased: stats.skippedLeased,
    actions_advanced: stats.actionsAdvanced,
    actions_failed: stats.actionsFailed,
    actions_rebroadcast: stats.actionsRebroadcast,
    requests_claimed: stats.requestsClaimed,
    requests_advanced: stats.requestsAdvanced,
    requests_closed_unknown: stats.requestsClosedUnknown,
    errors: stats.errors,
  });
  if (stats.errors > 0) {
    throw new Error(`Earn queued withdrawal reconciliation had ${stats.errors} errors`);
  }
}

/**
 * Read a bounded snapshot once, then claim only actions ready to be processed.
 */
async function reconcileActions(
  env: Env,
  ledger: QueueLedger,
  actions: readonly EarnVaultWithdrawalRequestActionRow[],
  stats: QueueReconciliationStats
): Promise<void> {
  const { rows: candidates, skippedLeased } = await ledger.readRecoveryObservations(actions);
  stats.skippedLeased += skippedLeased;
  if (candidates.length === 0) return;
  const { environment } = currentClusterScope();
  let rpc: SolanaRpc;
  let statuses: Array<SignatureStatusInfo | null>;
  try {
    rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
    statuses = await getSignatureStatuses(
      rpc,
      // SAFETY: an action row stores the base58 signature of the owner-signed transaction SDP
      // verified at submit.
      candidates.map((row) => row.signature as Signature),
      { searchTransactionHistory: true }
    );
  } catch (error) {
    stats.errors += candidates.length;
    getLogger().error(
      { environment, actions: candidates.length, error },
      "earn queued withdrawal reconciliation: signature batch unreadable"
    );
    return;
  }

  const { providerSignatures, legacySignatures } = await custodyRecoverySignatures(
    env,
    candidates.flatMap((row, index) =>
      awaitsChain(row, statuses[index])
        ? [{ organizationId: row.organization_id, signature: row.signature }]
        : []
    )
  );
  const expiry = await readActionExpiry(
    rpc,
    environment,
    candidates,
    statuses,
    stats,
    providerSignatures
  );
  const observations = new Map<string, ActionRecoveryObservation>(
    candidates.map((row, index) => [
      row.id,
      {
        row,
        status: expiry.statuses[index] ?? null,
        height: expiry.heightFor(index),
        observeOnly: legacySignatures.has(row.signature),
      },
    ])
  );
  const db = getDb(env);
  // The shared read reserves nothing. Slow providers only hold four actions;
  // the fast observer can keep advancing the rest of this snapshot.
  for (let offset = 0; offset < candidates.length; offset += ACTION_RECOVERY_CONCURRENCY) {
    const selected = candidates.slice(offset, offset + ACTION_RECOVERY_CONCURRENCY);
    const claim = await ledger.claimRecoveryObservations(selected, EARN_RECOVERY_LEASE_SECONDS);
    stats.skippedLeased += selected.length - claim.rows.length;
    stats.actionsClaimed += claim.rows.length;
    try {
      await reconcileClaimedActions(env, ledger, claim.rows, stats, claim.token, rpc, observations);
    } finally {
      await releaseEarnObservations(db, "withdrawal_action", claim.rows, claim.token, 5_000);
    }
  }
}

interface ActionRecoveryObservation {
  row: EarnVaultWithdrawalRequestActionRow;
  status: SignatureStatusInfo | null;
  height: bigint | null;
  observeOnly: boolean;
}

async function reconcileClaimedActions(
  env: Env,
  ledger: QueueLedger,
  actions: readonly EarnVaultWithdrawalRequestActionRow[],
  stats: QueueReconciliationStats,
  token: string,
  rpc: SolanaRpc,
  observations: ReadonlyMap<string, ActionRecoveryObservation>
): Promise<void> {
  const results = await mapSettledWithConcurrency(
    [...actions],
    ACTION_RECOVERY_CONCURRENCY,
    async (actionRow) => {
      let failed = false;
      try {
        if (!(await renewEarnObservation(getDb(env), "withdrawal_action", actionRow, token)))
          return;
        const observed = observations.get(actionRow.id);
        if (!observed || !matchesEarnRecoveryTransaction(observed.row, actionRow))
          throw new Error("Queued action changed after its recovery observation");
        const outcome = await reconcileAction(env, ledger, actionRow, observed.status, {
          rpc,
          // A saved miss cannot count as a later observation after another
          // worker records the first absence or changes this action's state.
          observeOnly: observed.observeOnly,
          currentHeight: unchangedEarnRecoveryState(observed.row, actionRow)
            ? observed.height
            : null,
        });
        if (outcome === "advanced") stats.actionsAdvanced += 1;
        else if (outcome === "failed") stats.actionsFailed += 1;
        else if (outcome === "rebroadcast") stats.actionsRebroadcast += 1;
      } catch (error) {
        failed = true;
        stats.errors += 1;
        getLogger().error(
          { actionId: actionRow.id, requestId: actionRow.withdrawal_request_id, error },
          "earn queued withdrawal reconciliation: action remains unsettled"
        );
      } finally {
        await releaseEarnObservation(
          getDb(env),
          "withdrawal_action",
          actionRow,
          token,
          earnObservationDelay(actionRow.created_at, failed)
        );
      }
    }
  );
  for (const result of results) {
    if (result.status === "rejected") {
      stats.errors += 1;
      getLogger().error(
        { error: result.reason },
        "earn queued withdrawal reconciliation: observation lease release failed"
      );
    }
  }
}

/**
 * Claim each due request only when the worker is ready to reconcile it.
 *
 * Pre-claiming the whole tick lets a fixed lease expire while later rows wait
 * in memory behind action and provider work. One-at-a-time claims keep the
 * lease attached to active work while the max count still bounds each tick.
 */
export async function visitOpenRequestsJustInTime(
  ledger: Pick<QueueLedger, "claimOpenRequests">,
  maxRequests: number,
  visit: (request: EarnVaultWithdrawalRequestRow) => Promise<void>
): Promise<number> {
  const { environment } = currentClusterScope();
  let claimed = 0;
  while (claimed < maxRequests) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- claiming immediately before serial provider work keeps the durable lease fresh.
    const [request] = await ledger.claimOpenRequests({ environment, limit: 1 });
    if (!request) break;
    claimed += 1;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- serial pacing protects provider and RPC capacity.
    await visit(request);
  }
  return claimed;
}

/** Share the queued-action reducer without granting send or expiry authority. */
export function observeEarnWithdrawalActionStatus(
  env: Env,
  action: EarnVaultWithdrawalRequestActionRow,
  status: SignatureStatusInfo | null,
  rpc: SolanaRpc
): Promise<"advanced" | "failed" | "rebroadcast" | "unchanged"> {
  if (action.environment !== currentClusterScope().environment) {
    throw new Error("Earn withdrawal action belongs to another observation environment");
  }
  return reconcileAction(
    env,
    createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env)),
    action,
    status,
    {
      rpc,
      currentHeight: null,
      observationTimeoutMs: 2_000,
    }
  );
}

export async function reconcileAction(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  status: SignatureStatusInfo | null,
  chain: {
    rpc: HistoryRpc;
    currentHeight: bigint | null;
    observationTimeoutMs?: number;
    observeOnly?: boolean;
  }
): Promise<"advanced" | "failed" | "rebroadcast" | "unchanged"> {
  // A current release may affect a replacement at the same owner PDA. Keep
  // older financial history isolated while that accepted action can execute.
  if (
    await ledger.isRequestFencedByCurrentRedemptionRelease({
      organizationId: actionRow.organization_id,
      environment: actionRow.environment,
      withdrawalRequestId: actionRow.withdrawal_request_id,
    })
  )
    return "unchanged";
  if (status?.confirmationStatus === "finalized") {
    const receipt = await finalizedQueueTransaction(chain.rpc, actionRow.signature);
    if (!receipt?.meta || receipt.meta.err === undefined) return "unchanged";
    await recordActionFee(env, actionRow, receipt);
    if (receipt.meta.err !== null) {
      await failAction(ledger, actionRow, describeError(receipt.meta.err));
      return "failed";
    }
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "finalized",
    });
    await projectFinalizedAction(
      env,
      ledger,
      actionRow,
      chain.rpc,
      receipt,
      chain.observationTimeoutMs
    );
    return "advanced";
  }
  if (status?.err) return "unchanged";
  if (status?.confirmationStatus === "confirmed") {
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "confirmed",
    });
    return actionRow.status === "confirmed" ? "unchanged" : "advanced";
  }
  if (status !== null) {
    if (actionRow.status === "requested") {
      await ledger.advanceAction({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        toStatus: "submitted",
      });
      return "advanced";
    }
    return "unchanged";
  }

  if (chain.currentHeight === null) return "unchanged";
  // A batched provider-owned signature already received a null height. Single-action
  // callers still need to classify the signature before considering expiry.
  const request = { organizationId: actionRow.organization_id, signature: actionRow.signature };
  if (
    chain.observeOnly === undefined &&
    (await asyncCustodySignatures(env, [request])).has(actionRow.signature)
  )
    return "unchanged";
  if (actionRow.status === "confirmed") return "unchanged";
  if (actionRow.status !== "requested" && actionRow.status !== "submitted") return "unchanged";
  if (
    chain.currentHeight !== null &&
    chain.currentHeight > BigInt(actionRow.last_valid_block_height)
  ) {
    if (actionRow.action === "cancel" && actionRow.status === "requested") {
      const observation = await ledger.observeExpiredUnknownSignature({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        evidence: "cancel_signature",
      });
      if (observation !== "repeat") return "unchanged";
    }
    // A null signature lookup is not proof that the signed transaction never
    // landed: RPC history can omit an old signature while the queue PDA is
    // still live (or has already closed). Consult provider state before making
    // any terminal decision so a real escrow can never disappear from the
    // durable recovery queue merely because signature history was incomplete.
    return recoverExpiredUnknownAction(env, ledger, actionRow, chain.rpc);
  }
  if (chain.observeOnly ?? (await legacyCustodySignatures(env, [request])).has(actionRow.signature))
    return "unchanged";
  await broadcastVaultTransaction({
    deadline: createVaultDeadline(),
    bytes: Uint8Array.from(Buffer.from(actionRow.signed_transaction, "base64")),
  });
  await ledger.advanceAction({
    actionId: actionRow.id,
    organizationId: actionRow.organization_id,
    toStatus: "submitted",
  });
  return "rebroadcast";
}

async function recoverExpiredUnknownAction(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  rpc: HistoryRpc
): Promise<"advanced" | "failed" | "unchanged"> {
  const request = await ledger.getById({
    organizationId: actionRow.organization_id,
    environment: actionRow.environment,
    withdrawalRequestId: actionRow.withdrawal_request_id,
  });
  if (!request) throw new Error(`Missing queued withdrawal ${actionRow.withdrawal_request_id}`);

  if (request.mechanism === "operator_redemption") {
    return recoverExpiredUnknownParAction(env, ledger, actionRow, request, rpc);
  }

  const client = resolveVaultQueuedWithdrawClient(env, request.provider, createVaultDeadline());
  if (!client) throw new Error(`Queued withdrawal provider ${request.provider} is unavailable`);
  const lookup = await client.readQueuedWithdrawalRequest(
    { env, environment: request.environment },
    { providerReference: request.vault_address, requestAddress: request.request_address }
  );

  if (lookup.status !== "closedOrUnknown") {
    assertLiveRequest(request, lookup);
    if (actionRow.action === "cancel") {
      if (lookup.status !== "expiredCancelable") {
        throw new Error(
          `Expired cancellation ${actionRow.id} found queue request in ${lookup.status}`
        );
      }
      const recovered = await recoverFinalizedReceipt(env, ledger, actionRow, rpc);
      if (recovered !== null) return recovered;
      await ledger.failActionAndRecoverRequest({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "Cancellation blockhash expired while the queue request remained open",
        nonce: lookup.request.nonce,
        creationTimestamp: lookup.request.creationTimestamp,
        quotedAssets: lookup.request.assets,
        maturityTimestamp: lookup.request.maturityTimestamp,
        deadlineTimestamp: lookup.request.deadlineTimestamp,
        lastIndexError: null,
      });
      return "failed";
    }

    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    await projectLiveRequest(ledger, request, lookup);
    return "advanced";
  }

  const closing = await findClosingEvent(env, rpc, request, client);
  if (closing !== null) {
    assertClosingIdentity(request, closing.event);
    await projectClosingEvent(ledger, request, closing);
    if (actionRow.action === "cancel") {
      if (closing.event.kind === "withdrawalFulfilled") {
        await ledger.advanceAction({
          actionId: actionRow.id,
          organizationId: actionRow.organization_id,
          toStatus: "failed",
          failureReason: "Queue request was fulfilled before cancellation finalized",
        });
        return "failed";
      }
      if (closing.signature === actionRow.signature) {
        await ledger.advanceAction({
          actionId: actionRow.id,
          organizationId: actionRow.organization_id,
          toStatus: "finalized",
        });
        return "advanced";
      }
      await ledger.advanceAction({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        toStatus: "failed",
        failureReason: "Queue request was cancelled by a different transaction",
      });
      return "failed";
    }
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    return "advanced";
  }

  if (actionRow.action === "cancel") {
    // The request existed before this cancellation was built, so its now-closed
    // PDA is authoritative evidence that some terminal path won. Keep the
    // signed action and request retryable while address history catches up.
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "closed_or_unknown",
      lastIndexError: "Queue PDA closed while cancellation signature history was unavailable",
    });
    return "advanced";
  }

  return recoverAbsentCreation(env, ledger, actionRow, request, rpc);
}

async function recoverExpiredUnknownParAction(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  request: EarnVaultWithdrawalRequestRow,
  rpc: HistoryRpc
): Promise<"advanced" | "failed" | "unchanged"> {
  const client = resolveVaultParRedemptionClient(env, request.provider, createVaultDeadline());
  if (!client) throw new Error(`Par-redemption provider ${request.provider} is unavailable`);
  const lookup = await client.readParRedemptionRequest(
    { env, environment: request.environment },
    { providerReference: request.vault_address, requestAddress: request.request_address }
  );
  if (lookup.status !== "closedOrUnknown") {
    assertLiveParRequest(request, lookup);
    if (actionRow.action === "cancel") {
      const recovered = await recoverFinalizedReceipt(env, ledger, actionRow, rpc);
      if (recovered !== null) return recovered;
      await ledger.failActionAndRecoverRequest({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        failureCode: "TRANSACTION_EXPIRED",
        failureReason: "Cancellation blockhash expired while the par redemption remained open",
        lastIndexError: null,
      });
      return "failed";
    }
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "pending",
      lastIndexError: null,
    });
    return "advanced";
  }

  const closing = await findClosingParEvent(env, rpc, request, client);
  if (closing !== null) {
    assertParEventIdentity(request, closing.event);
    await projectClosingParEvent(ledger, request, closing);
    if (actionRow.action === "cancel") {
      if (closing.event.kind === "redemptionFulfilled") {
        await ledger.advanceAction({
          actionId: actionRow.id,
          organizationId: actionRow.organization_id,
          toStatus: "failed",
          failureReason: "Par redemption completed before cancellation finalized",
        });
        return "failed";
      }
      await ledger.advanceAction({
        actionId: actionRow.id,
        organizationId: actionRow.organization_id,
        toStatus: closing.signature === actionRow.signature ? "finalized" : "failed",
        ...(closing.signature === actionRow.signature
          ? {}
          : { failureReason: "Par redemption was cancelled by a different transaction" }),
      });
      return closing.signature === actionRow.signature ? "advanced" : "failed";
    }
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    return "advanced";
  }

  if (actionRow.action === "cancel") {
    await ledger.advanceAction({
      actionId: actionRow.id,
      organizationId: actionRow.organization_id,
      toStatus: "submitted",
    });
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "closed_or_unknown",
      lastIndexError: "Par-redemption PDA closed while transaction history was unavailable",
    });
    return "advanced";
  }
  return recoverAbsentCreation(env, ledger, actionRow, request, rpc);
}

/** Missing signature history can hide either a successful or a failed transaction.
 * Only a missing receipt allows the caller to continue proving expiry. */
async function recoverFinalizedReceipt(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  rpc: HistoryRpc
): Promise<"advanced" | "failed" | null> {
  const transaction = await finalizedQueueTransaction(rpc, actionRow.signature);
  if (transaction === null) return null;
  if (!transaction.meta || transaction.meta.err === undefined) {
    throw new Error(`Queued withdrawal action ${actionRow.id} has no historical execution result`);
  }
  await recordActionFee(env, actionRow, transaction);
  if (transaction.meta.err !== null) {
    await failAction(ledger, actionRow, describeError(transaction.meta.err));
    return "failed";
  }
  await projectFinalizedAction(env, ledger, actionRow, rpc, transaction);
  await ledger.advanceAction({
    actionId: actionRow.id,
    organizationId: actionRow.organization_id,
    toStatus: "finalized",
  });
  return "advanced";
}

/**
 * Release a never-landed create only after finalized expiry, a slot-fenced
 * signature miss, absent provider state/history, and two spaced transaction
 * history misses. Provider-proven obligations remain recoverable indefinitely.
 */
async function recoverAbsentCreation(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  request: EarnVaultWithdrawalRequestRow,
  rpc: HistoryRpc
): Promise<"advanced" | "failed" | "unchanged"> {
  const recoveredReceipt = await recoverFinalizedReceipt(env, ledger, actionRow, rpc);
  if (recoveredReceipt !== null) return recoveredReceipt;
  if (
    request.nonce !== null ||
    request.creation_timestamp !== null ||
    request.provider_state_observed === true ||
    (request.provider_state_observed === null && request.status !== "creating")
  )
    return "unchanged";
  const observation = await ledger.observeExpiredUnknownSignature({
    actionId: actionRow.id,
    organizationId: actionRow.organization_id,
    evidence: "absent_creation",
  });
  if (observation !== "repeat") return "unchanged";
  const recovered = await ledger.failActionAndRecoverRequest({
    actionId: actionRow.id,
    organizationId: actionRow.organization_id,
    failureCode: "TRANSACTION_EXPIRED",
    failureReason:
      "Transaction blockhash expired without a provider request or finalized transaction",
  });
  return recovered === null ? "unchanged" : "failed";
}

async function failAction(
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  reason: string
): Promise<void> {
  await ledger.failActionAndRecoverRequest({
    actionId: actionRow.id,
    organizationId: actionRow.organization_id,
    failureCode: "TRANSACTION_FAILED",
    failureReason: reason,
  });
}

// Both projection paths already hold the complete finalized receipt. Keep
// it for accounting even when lifecycle decoding needs only the logs.
type FinalizedQueueReceipt = NonNullable<Awaited<ReturnType<typeof finalizedQueueTransaction>>>;

/** A foreign receipt proves neither a closing event nor a failed or absent creation. */
async function finalizedQueueTransaction(
  rpc: HistoryRpc,
  signature: string,
  abortSignal?: AbortSignal
) {
  const transaction = await rpc
    // SAFETY: the signature comes from a verified intent or finalized address history.
    .getTransaction(signature as Signature, {
      commitment: "finalized",
      encoding: "json",
      maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
    })
    .send({ abortSignal });
  if (transaction !== null && transaction.transaction?.signatures?.[0] !== signature)
    throw new Error("Queued withdrawal receipt does not match the requested signature");
  return transaction;
}

function recordActionFee(
  env: Env,
  action: EarnVaultWithdrawalRequestActionRow,
  receipt: FinalizedQueueReceipt
): Promise<void> {
  return recordNetworkFee(
    env,
    { id: action.client_request_id, organizationId: action.organization_id },
    {
      fee: receipt.meta?.fee,
      // A receipt without its message still settles. Its fee stays unknown.
      accountKeys: receipt.transaction.message?.accountKeys,
      blockTime: receipt.blockTime,
    }
  );
}

async function transactionObservation(
  rpc: HistoryRpc,
  signature: string,
  observed?: RawTransactionResponse,
  abortSignal?: AbortSignal
) {
  const transaction = observed ?? (await finalizedQueueTransaction(rpc, signature, abortSignal));
  if (
    transaction === null ||
    transaction.meta === null ||
    transaction.meta.err === undefined ||
    transaction.meta.err !== null
  )
    return null;
  const logs = transaction.meta.logMessages ?? null;
  return {
    slot: transaction.slot?.toString(),
    receipt: { transaction: transaction.transaction, meta: transaction.meta },
    logs,
    logsReadable: logs !== null && !logs.includes("Log truncated"),
    blockTime:
      transaction.blockTime === null || transaction.blockTime === undefined
        ? null
        : String(transaction.blockTime),
  };
}

async function lifecycleEvents(
  env: Env,
  client: EarnVaultQueuedWithdrawProvider,
  request: EarnVaultWithdrawalRequestRow,
  observation: { receipt: EarnVaultQueuedWithdrawalReceipt; logsReadable: boolean }
) {
  return client.decodeQueuedWithdrawalLifecycleEvents(
    { env, environment: request.environment },
    {
      providerReference: request.vault_address,
      requestAddress: request.request_address,
      receipt: observation.receipt,
      logsReadable: observation.logsReadable,
      shareDecimals: request.share_decimals,
      assetDecimals: request.asset_decimals,
    }
  );
}

async function parLifecycleEvents(
  env: Env,
  client: Pick<EarnVaultParRedemptionProvider, "decodeParRedemptionLifecycleEvents">,
  request: Pick<
    ParLifecycleContext,
    "environment" | "request_address" | "vault_address" | "share_decimals" | "asset_decimals"
  >,
  observation: { logs: readonly string[] | null; blockTime: string | null } | null
): Promise<readonly EarnVaultParRedemptionLifecycleEvent[]> {
  return client.decodeParRedemptionLifecycleEvents(
    { env, environment: request.environment },
    {
      providerReference: request.vault_address,
      requestAddress: request.request_address,
      logs: observation?.logs ?? null,
      blockTime: observation?.blockTime ?? null,
      shareDecimals: request.share_decimals,
      assetDecimals: request.asset_decimals,
    }
  );
}

/**
 * Read only the requested inventory from the already authenticated creation
 * receipt. The operator can delegate wYLDS without changing its balance.
 * The validated request event, not a token delta, establishes units locked.
 */
function requestUnitsBefore(
  request: EarnVaultWithdrawalRequestRow,
  receipt: FinalizedQueueReceipt
) {
  if (!earnProviderUsesSingleShareAccount(request.provider)) return;
  const recovery = compareDecimalAmounts(request.shares, "0") === 0;
  const mint = recovery ? request.intermediate_mint : request.share_mint;
  const units = recovery ? request.intermediate_amount : request.shares;
  if (!mint || !units) return;
  const decimals = recovery ? request.asset_decimals : request.share_decimals;
  const balances = receipt.meta?.preTokenBalances;
  if (!balances || decimals == null) return;
  const amount = singleTokenBalanceBefore(
    balances.map(toParsedTokenBalance),
    { owner: request.owner_address, mint },
    decimals
  );
  if (amount === undefined) return;
  const value = formatDecimalAmount(amount, decimals);
  return compareDecimalAmounts(value, units) >= 0 ? value : undefined;
}

async function projectFinalizedAction(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  rpc: HistoryRpc,
  observed: FinalizedQueueReceipt,
  timeoutMs?: number
): Promise<void> {
  const request = await ledger.getById({
    organizationId: actionRow.organization_id,
    environment: actionRow.environment,
    withdrawalRequestId: actionRow.withdrawal_request_id,
  });
  if (!request) throw new Error(`Missing queued withdrawal ${actionRow.withdrawal_request_id}`);
  if (request.mechanism === "operator_redemption") {
    await projectFinalizedParAction(env, ledger, actionRow, request, rpc, observed, timeoutMs);
    return;
  }
  const deadline = createVaultDeadline(timeoutMs);
  const client = resolveVaultQueuedWithdrawClient(env, request.provider, deadline);
  if (!client) throw new Error(`Queued withdrawal provider ${request.provider} is unavailable`);
  const observation = await deadline.run("Queued transaction observation", () =>
    transactionObservation(rpc, actionRow.signature, observed)
  );
  if (!observation) throw new Error("Missing successful queued transaction receipt");
  const { events } = await deadline.run("Queued transaction events", () =>
    lifecycleEvents(env, client, request, observation)
  );
  if (actionRow.action === "request") {
    const event = events.find(
      (candidate) =>
        candidate.kind === "withdrawalRequested" &&
        String(candidate.requestAddress) === request.request_address
    );
    if (event?.kind !== "withdrawalRequested") {
      throw new Error(`Finalized request ${actionRow.signature} had no matching lifecycle event`);
    }
    assertRequestedEvent(request, event);
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: statusAt(event.maturityTimestamp, event.deadlineTimestamp),
      nonce: event.nonce,
      creationTimestamp: event.creationTimestamp,
      receiptSlot: observed.slot?.toString(),
      unitsBefore: requestUnitsBefore(request, observed),
      quotedAssets: event.assets,
      maturityTimestamp: event.maturityTimestamp,
      deadlineTimestamp: event.deadlineTimestamp,
    });
    return;
  }

  const event = events.find(
    (candidate) =>
      candidate.kind === "withdrawalCancelled" &&
      String(candidate.requestAddress) === request.request_address
  );
  if (event?.kind !== "withdrawalCancelled") {
    throw new Error(
      `Finalized cancellation ${actionRow.signature} had no matching lifecycle event`
    );
  }
  assertClosingIdentity(request, event);
  await ledger.advanceRequest({
    withdrawalRequestId: request.id,
    organizationId: request.organization_id,
    toStatus: "cancelled",
    closingSignature: actionRow.signature,
    closingSlot: observed.slot?.toString(),
    nonce: event.nonce,
    cancelledAt: epochSecondsIso(event.cancelledAt),
  });
}

async function projectFinalizedParAction(
  env: Env,
  ledger: QueueLedger,
  actionRow: EarnVaultWithdrawalRequestActionRow,
  request: EarnVaultWithdrawalRequestRow,
  rpc: HistoryRpc,
  observed: FinalizedQueueReceipt,
  timeoutMs?: number
): Promise<void> {
  const deadline = createVaultDeadline(timeoutMs);
  const client = resolveVaultParRedemptionClient(env, request.provider, deadline);
  if (!client) throw new Error(`Par-redemption provider ${request.provider} is unavailable`);
  const observation = await deadline.run("Redemption transaction observation", () =>
    transactionObservation(rpc, actionRow.signature, observed)
  );
  const events = await deadline.run("Redemption transaction events", () =>
    parLifecycleEvents(env, client, request, observation)
  );
  if (actionRow.action === "request") {
    const event = events.find(
      (candidate) =>
        candidate.kind === "redemptionRequested" &&
        String(candidate.requestAddress) === request.request_address
    );
    if (event?.kind !== "redemptionRequested") {
      throw new Error(
        `Finalized par request ${actionRow.signature} had no matching lifecycle event`
      );
    }
    assertParEventIdentity(request, event);
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "pending",
      creationTimestamp: event.occurredAt,
      receiptSlot: observed.slot?.toString(),
      unitsBefore: requestUnitsBefore(request, observed),
      lastIndexError: null,
    });
    return;
  }

  const event = events.find(
    (candidate) =>
      candidate.kind === "redemptionCancelled" &&
      String(candidate.requestAddress) === request.request_address
  );
  if (event?.kind !== "redemptionCancelled") {
    throw new Error(
      `Finalized par cancellation ${actionRow.signature} had no matching lifecycle event`
    );
  }
  assertParEventIdentity(request, event);
  await ledger.advanceRequest({
    withdrawalRequestId: request.id,
    organizationId: request.organization_id,
    toStatus: "cancelled",
    closingSignature: actionRow.signature,
    closingSlot: observed.slot?.toString(),
    cancelledAt: epochSecondsIso(event.occurredAt),
    lastIndexError: null,
  });
}

function assertParEventIdentity(
  request: EarnVaultWithdrawalRequestRow,
  event: EarnVaultParRedemptionLifecycleEvent
): void {
  if (
    String(event.requestAddress) !== request.request_address ||
    String(event.owner) !== request.owner_address ||
    String(event.intermediateMint) !== request.intermediate_mint ||
    event.intermediateAmount !== request.intermediate_amount
  ) {
    throw new Error(`Par redemption ${request.id} lifecycle event has a foreign identity`);
  }
}

function statusAt(
  maturityTimestamp: string,
  deadlineTimestamp: string
): "pending" | "fulfillable" | "expired_cancelable" {
  const now = BigInt(Math.floor(Date.now() / 1_000));
  if (now < BigInt(maturityTimestamp)) return "pending";
  if (now <= BigInt(deadlineTimestamp)) return "fulfillable";
  return "expired_cancelable";
}

function assertRequestedEvent(
  request: EarnVaultWithdrawalRequestRow,
  event: RequestedLifecycleEvent
): void {
  if (
    String(event.assetMint) !== request.token_mint ||
    event.shares !== request.shares ||
    String(event.owner) !== request.owner_address
  ) {
    throw new Error(`Queued withdrawal ${request.id} lifecycle event disagrees with signed intent`);
  }
}

export function assertClosingIdentity(
  request: EarnVaultWithdrawalRequestRow,
  event: ClosingLifecycleEvent
): void {
  if (
    String(event.requestAddress) !== request.request_address ||
    String(event.assetMint) !== request.token_mint ||
    String(event.owner) !== request.owner_address ||
    (request.nonce !== null && event.nonce !== request.nonce) ||
    (event.kind === "withdrawalCancelled"
      ? event.sharesReturned !== request.shares
      : event.sharesBurned !== request.shares)
  ) {
    throw new Error(`Queued withdrawal ${request.id} closing event has a foreign identity`);
  }
}

function assertLiveRequest(
  request: EarnVaultWithdrawalRequestRow,
  lookup: Exclude<EarnVaultQueuedWithdrawalRequestLookup, { status: "closedOrUnknown" }>
): void {
  // Both addresses the adapter returns must name the request this sweep set
  // out to read: a same-owner, same-vault neighbor returned here would
  // otherwise have its nonce and timing projected onto this request, and the
  // real close event would then fail the nonce check forever.
  if (
    lookup.requestAddress !== request.request_address ||
    lookup.request.requestAddress !== request.request_address
  ) {
    throw new Error(`Queued withdrawal ${request.id} PDA read returned a foreign request address`);
  }
  // The top-level status is the adapter's read verdict; `request.status` is
  // the account's own field. Projecting state only when they agree keeps a
  // partially decoded read from persisting half of the provider's truth.
  if (lookup.status !== lookup.request.status) {
    throw new Error(`Queued withdrawal ${request.id} PDA read has incoherent status`);
  }
  if (
    lookup.request.providerReference !== request.vault_address ||
    lookup.request.assetMint !== request.token_mint ||
    lookup.request.shares !== request.shares ||
    lookup.request.owner !== request.owner_address
  ) {
    throw new Error(`Queued withdrawal ${request.id} PDA identity disagrees with durable intent`);
  }
  if (
    request.nonce !== null &&
    (lookup.request.nonce !== request.nonce ||
      lookup.request.assets !== request.quoted_assets ||
      lookup.request.maturityTimestamp !== request.maturity_timestamp ||
      lookup.request.deadlineTimestamp !== request.deadline_timestamp)
  ) {
    throw new Error(`Queued withdrawal ${request.id} PDA terms changed after landing`);
  }
}

async function projectLiveRequest(
  ledger: QueueLedger,
  request: EarnVaultWithdrawalRequestRow,
  lookup: Exclude<EarnVaultQueuedWithdrawalRequestLookup, { status: "closedOrUnknown" }>
): Promise<void> {
  const providerStatus =
    lookup.status === "expiredCancelable" ? "expired_cancelable" : lookup.status;
  const toStatus = request.status === "cancelling" ? "cancelling" : providerStatus;
  await ledger.advanceRequest({
    withdrawalRequestId: request.id,
    organizationId: request.organization_id,
    toStatus,
    nonce: lookup.request.nonce,
    creationTimestamp: lookup.request.creationTimestamp,
    quotedAssets: lookup.request.assets,
    maturityTimestamp: lookup.request.maturityTimestamp,
    deadlineTimestamp: lookup.request.deadlineTimestamp,
    lastIndexError: null,
    nextCheckAt: nextQueuedWithdrawalCheckAt(
      toStatus,
      lookup.request.maturityTimestamp,
      Date.now()
    ),
  });
}

/**
 * Schedule the next provider read without delaying a meaningful transition.
 *
 * Pending queue requests cannot be fulfilled or cancelled before their
 * provider-authenticated maturity, so they may back off for up to 15 minutes.
 * The schedule never adds delay beyond maturity or the normal one-minute
 * cadence. Every other open state remains on that one-minute cadence.
 */
export function nextQueuedWithdrawalCheckAt(
  status: EarnVaultWithdrawalRequestRow["status"],
  maturityTimestamp: string | null,
  nowMs = Date.now()
): string | null {
  if (status === "fulfilled" || status === "cancelled" || status === "failed") return null;
  const minimumNextMs = nowMs + OPEN_REQUEST_POLL_MS;
  if (status !== "pending" || maturityTimestamp === null) {
    return new Date(minimumNextMs).toISOString();
  }

  const nowSeconds = BigInt(Math.floor(nowMs / 1_000));
  const maturitySeconds = BigInt(maturityTimestamp);
  const maximumNextSeconds = nowSeconds + BigInt(PENDING_REQUEST_MAX_POLL_MS / 1_000);
  const usefulNextSeconds =
    // biome-ignore lint/complexity/useMathMinMax: Math.min rejects bigint operands.
    maturitySeconds < maximumNextSeconds ? maturitySeconds : maximumNextSeconds;
  const usefulNextMs = Number(usefulNextSeconds) * 1_000;
  return new Date(Math.max(minimumNextMs, usefulNextMs)).toISOString();
}

async function reconcileRequest(
  env: Env,
  ledger: QueueLedger,
  request: EarnVaultWithdrawalRequestRow
): Promise<"advanced" | "closedUnknown" | "unchanged"> {
  if (request.mechanism === "operator_redemption") {
    return reconcileParRequest(env, ledger, request);
  }
  const client = resolveVaultQueuedWithdrawClient(env, request.provider, createVaultDeadline());
  if (!client) throw new Error(`Queued withdrawal provider ${request.provider} is unavailable`);
  const lookup = await client.readQueuedWithdrawalRequest(
    { env, environment: request.environment },
    { providerReference: request.vault_address, requestAddress: request.request_address }
  );
  if (lookup.status !== "closedOrUnknown") {
    assertLiveRequest(request, lookup);
    const providerStatus =
      lookup.status === "expiredCancelable" ? "expired_cancelable" : lookup.status;
    const toStatus = request.status === "cancelling" ? "cancelling" : providerStatus;
    await projectLiveRequest(ledger, request, lookup);
    return STATUS_EQUIVALENT[request.status] === lookup.status || toStatus === request.status
      ? "unchanged"
      : "advanced";
  }

  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  const closing = await findClosingEvent(env, rpc, request, client);
  if (closing === null) {
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "closed_or_unknown",
      lastIndexError: "Queue PDA closed without a matching finalized lifecycle event yet",
      nextCheckAt: nextQueuedWithdrawalCheckAt(
        "closed_or_unknown",
        request.maturity_timestamp,
        Date.now()
      ),
    });
    return "closedUnknown";
  }
  assertClosingIdentity(request, closing.event);
  await projectClosingEvent(ledger, request, closing);
  return "advanced";
}

function assertLiveParRequest(
  request: EarnVaultWithdrawalRequestRow,
  lookup: Exclude<EarnVaultParRedemptionRequestLookup, { status: "closedOrUnknown" }>
): void {
  if (
    lookup.requestAddress !== request.request_address ||
    lookup.request.requestAddress !== request.request_address ||
    lookup.request.providerReference !== request.vault_address ||
    lookup.request.owner !== request.owner_address ||
    lookup.request.intermediateMint !== request.intermediate_mint ||
    lookup.request.intermediateAmount !== request.intermediate_amount
  ) {
    throw new Error(`Par redemption ${request.id} account disagrees with durable intent`);
  }
}

export async function reconcileParRequest(
  env: Env,
  ledger: QueueLedger,
  request: EarnVaultWithdrawalRequestRow
): Promise<"advanced" | "closedUnknown" | "unchanged"> {
  if (
    await ledger.isRequestFencedByCurrentRedemptionRelease({
      organizationId: request.organization_id,
      environment: request.environment,
      withdrawalRequestId: request.id,
    })
  )
    return "unchanged";
  const client = resolveVaultParRedemptionClient(env, request.provider, createVaultDeadline());
  if (!client) throw new Error(`Par-redemption provider ${request.provider} is unavailable`);
  const lookup = await client.readParRedemptionRequest(
    { env, environment: request.environment },
    { providerReference: request.vault_address, requestAddress: request.request_address }
  );
  if (lookup.status !== "closedOrUnknown") {
    assertLiveParRequest(request, lookup);
    const toStatus = request.status === "cancelling" ? "cancelling" : "pending";
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus,
      lastIndexError: null,
      nextCheckAt: nextQueuedWithdrawalCheckAt(toStatus, request.maturity_timestamp, Date.now()),
    });
    return request.status === toStatus ? "unchanged" : "advanced";
  }

  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  const closing = await findClosingParEvent(env, rpc, request, client);
  if (closing === null) {
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "closed_or_unknown",
      lastIndexError: "Par-redemption PDA closed without a matching finalized event yet",
      nextCheckAt: nextQueuedWithdrawalCheckAt(
        "closed_or_unknown",
        request.maturity_timestamp,
        Date.now()
      ),
    });
    return "closedUnknown";
  }
  assertParEventIdentity(request, closing.event);
  await projectClosingParEvent(ledger, request, closing);
  return "advanced";
}

async function projectClosingParEvent(
  ledger: QueueLedger,
  request: EarnVaultWithdrawalRequestRow,
  closing: ClosingParEventObservation
): Promise<void> {
  if (closing.event.kind === "redemptionCancelled") {
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "cancelled",
      closingSignature: closing.signature,
      closingSlot: closing.slot,
      cancelledAt: epochSecondsIso(closing.event.occurredAt),
      lastIndexError: null,
    });
    return;
  }
  await ledger.advanceRequest({
    withdrawalRequestId: request.id,
    organizationId: request.organization_id,
    toStatus: "fulfilled",
    closingSignature: closing.signature,
    closingSlot: closing.slot,
    assetsPaid: closing.event.assetsPaid,
    fulfilledAt: epochSecondsIso(closing.event.occurredAt),
    lastIndexError: null,
  });
}

export async function projectClosingEvent(
  ledger: QueueLedger,
  request: EarnVaultWithdrawalRequestRow,
  closing: ClosingEventObservation
): Promise<void> {
  if (closing.event.kind === "withdrawalCancelled") {
    await ledger.advanceRequest({
      withdrawalRequestId: request.id,
      organizationId: request.organization_id,
      toStatus: "cancelled",
      closingSignature: closing.signature,
      closingSlot: closing.slot,
      nonce: closing.event.nonce,
      cancelledAt: epochSecondsIso(closing.event.cancelledAt),
      lastIndexError: null,
    });
    return;
  }
  await ledger.advanceRequest({
    withdrawalRequestId: request.id,
    organizationId: request.organization_id,
    toStatus: "fulfilled",
    closingSignature: closing.signature,
    closingSlot: closing.slot,
    nonce: closing.event.nonce,
    assetsPaid: closing.event.assetsPaid,
    fulfilledAt: epochSecondsIso(closing.event.fulfilledAt),
    lastIndexError: null,
  });
}

const STATUS_EQUIVALENT: Record<string, string> = {
  pending: "pending",
  fulfillable: "fulfillable",
  expired_cancelable: "expiredCancelable",
};

/**
 * A page of the request address's finalized history, newest first, cut at the creation, or at the
 * first entry from before `notBefore` when the address has been used before.
 *
 * The cut is made here and not with `until`: nodes refuse a bound they have no record of
 * (`-32020`), which is every creation that never landed, so that request could never be closed.
 */
async function historySinceCreation(
  rpc: HistoryRpc,
  request: Pick<EarnVaultWithdrawalRequestRow, "request_address" | "creation_signature">,
  before: Signature | undefined,
  notBefore = 0
) {
  const history = await rpc
    .getSignaturesForAddress(address(request.request_address), {
      commitment: "finalized",
      limit: CLOSING_HISTORY_PAGE_SIZE,
      before,
    })
    .send();
  const end = history.findIndex(
    ({ signature, blockTime }) =>
      signature === request.creation_signature ||
      (blockTime !== null && Number(blockTime) < notBefore)
  );
  return end === -1 ? history : history.slice(0, end);
}

/** A partial history can prove a close but cannot rule one out. */
export async function findClosingEvent(
  env: Env,
  rpc: HistoryRpc,
  request: EarnVaultWithdrawalRequestRow,
  client: EarnVaultQueuedWithdrawProvider
): Promise<ClosingEventObservation | null> {
  // Solver addresses identify one request. Par addresses can be reused.
  let firstFailure: PromiseRejectedResult | undefined;
  async function observe(signature: string): Promise<ClosingEventObservation | null> {
    const observation = await transactionObservation(rpc, signature);
    const result = observation ? await lifecycleEvents(env, client, request, observation) : null;
    const event = result?.events.find(
      (candidate) =>
        (candidate.kind === "withdrawalCancelled" || candidate.kind === "withdrawalFulfilled") &&
        candidate.requestAddress === request.request_address
    );
    if (event?.kind === "withdrawalCancelled" || event?.kind === "withdrawalFulfilled") {
      return { signature, event, slot: observation?.slot };
    }
    if (!result?.conclusive) {
      throw new Error(`Queued withdrawal history ${signature} has no readable finalized receipt`);
    }
    return null;
  }

  let before: Signature | undefined;
  for (let page = 0; page < CLOSING_HISTORY_MAX_PAGES; page += 1) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- pagination follows newest-first history to the known request-creation boundary.
    const history = await historySinceCreation(rpc, request, before);
    const closing = await observeHistoryNewestFirst(history, observe, (failure) => {
      firstFailure ??= failure;
    });
    if (closing) return closing;
    if (history.length < CLOSING_HISTORY_PAGE_SIZE) {
      if (firstFailure) throw firstFailure.reason;
      return null;
    }
    const oldest = history.at(-1)?.signature;
    if (!oldest) throw new Error("Queued withdrawal history has no pagination cursor");
    before = oldest as Signature;
  }
  throw new Error(
    `Queued withdrawal ${request.id} closing history exceeded ${CLOSING_HISTORY_MAX_PAGES} pages`
  );
}

/**
 * Decode finalized history in small parallel windows while preserving its
 * newest-first decision order. A window avoids a serial getTransaction
 * waterfall, but bounded concurrency protects the RPC and provider decoder.
 */
async function observeHistoryNewestFirst<T>(
  history: readonly RawSignatureInfo[],
  observe: (signature: string) => Promise<T | null>,
  deferFailure?: (failure: PromiseRejectedResult) => void
): Promise<T | null> {
  const candidates = history.filter((entry) => entry.err === null);
  for (let offset = 0; offset < candidates.length; offset += CLOSING_HISTORY_LOOKUP_CONCURRENCY) {
    const batch = candidates.slice(offset, offset + CLOSING_HISTORY_LOOKUP_CONCURRENCY);
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each bounded window must finish before the next reaches the RPC.
    const observations = await Promise.allSettled(batch.map((entry) => observe(entry.signature)));
    // Reusable par addresses require an unbroken newest-first history.
    // Solver queues can defer a failed read until all pages are exhausted.
    for (const observation of observations) {
      if (observation.status === "rejected") {
        if (!deferFailure) throw observation.reason;
        deferFailure(observation);
      } else if (observation.value) return observation.value;
    }
  }
  return null;
}

type ParRedemptionDecoder = Pick<
  EarnVaultParRedemptionProvider,
  "decodeParRedemptionLifecycleEvents"
>;
type ParRedemptionAddress = Pick<
  ParLifecycleContext,
  "environment" | "request_address" | "vault_address" | "share_decimals" | "asset_decimals"
>;

/** One cluster client and one deadline for a redemption history check. */
function redemptionHistoryReads() {
  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  const abortSignal = AbortSignal.timeout(REDEMPTION_CYCLE_TIMEOUT_MS);
  // Typed like any RPC deadline, so a slow node answers a retryable 503 and never a 500.
  const inTime = <T>(read: Promise<T>): Promise<T> =>
    read.catch((cause: unknown) => {
      throw abortSignal.aborted
        ? new RpcTimeoutError(REDEMPTION_CYCLE_TIMEOUT_MS, { cause })
        : cause;
    });
  return { rpc, abortSignal, inTime };
}

/**
 * The newest authenticated lifecycle event in `history`, which is newest first. A receipt
 * without complete logs is unknown evidence and throws; finding none proves nothing.
 */
async function newestParEvent(
  env: Env,
  client: ParRedemptionDecoder,
  request: ParRedemptionAddress,
  history: readonly RawSignatureInfo[],
  { rpc, abortSignal, inTime }: ReturnType<typeof redemptionHistoryReads>
): Promise<{ signature: string; event: EarnVaultParRedemptionLifecycleEvent } | null> {
  for (const entry of history) {
    if (entry.err !== null) continue;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- newest first, stopping at the first authenticated event.
    const observation = await inTime(
      transactionObservation(rpc, entry.signature, undefined, abortSignal)
    );
    if (!observation?.logs?.length || observation.blockTime === null || !observation.logsReadable)
      throw new RpcUnavailableError(
        "upstream_unavailable",
        "Redemption history has no complete finalized creation evidence yet",
        { cluster: currentClusterScope().cluster }
      );
    const events = await parLifecycleEvents(env, client, request, observation);
    const event = events
      .filter((candidate) => candidate.requestAddress === request.request_address)
      .at(-1);
    if (event) return { signature: entry.signature, event };
  }
  return null;
}

/**
 * A Hastra PDA contains no creation time or nonce. Identify the live cycle
 * by its latest authenticated creation, including same-amount replacements.
 * Confirmed history sees newer activity; an unfinalized receipt postpones use.
 */
export async function currentRedemptionCycle(
  env: Env,
  client: ParRedemptionDecoder,
  request: ParRedemptionAddress,
  owner: string,
  amount: string
): Promise<{ signature: string; createdAt: string; amount: string; mint: string } | null> {
  const reads = redemptionHistoryReads();
  // Check a small, bounded slice before exposing an effect. A busy address
  // with no readable creation in that slice needs a fresh review later.
  const history = await reads.inTime(
    reads.rpc
      .getSignaturesForAddress(address(request.request_address), {
        commitment: "confirmed",
        limit: REDEMPTION_HISTORY_PAGE_SIZE,
      })
      .send({ abortSignal: reads.abortSignal })
  );
  const newest = await newestParEvent(env, client, request, history, reads);
  return newest !== null &&
    newest.event.kind === "redemptionRequested" &&
    newest.event.owner === owner &&
    newest.event.intermediateAmount === amount
    ? {
        signature: newest.signature,
        amount,
        mint: newest.event.intermediateMint,
        createdAt: epochSecondsIso(newest.event.occurredAt),
      }
    : null;
}

/**
 * The creation a finalized release closed. Hastra reuses the owner's request address with no
 * nonce, so only its history says: the newest authenticated event before the release has to be
 * a creation by this owner of the amount the release gave back. Null proves nothing either way.
 */
export async function releasedRedemptionCreation(
  env: Env,
  client: ParRedemptionDecoder,
  request: ParRedemptionAddress,
  release: {
    signature: string;
    owner: string;
    amount: string;
    /** The creation the owner consented to, already authenticated for this owner and amount. */
    reviewedCreation: string | null;
  }
): Promise<string | null> {
  const reads = redemptionHistoryReads();
  const history = await reads.inTime(
    reads.rpc
      .getSignaturesForAddress(address(request.request_address), {
        commitment: "finalized",
        before: transactionSignature(release.signature),
        limit: REDEMPTION_HISTORY_PAGE_SIZE,
      })
      .send({ abortSignal: reads.abortSignal })
  );
  // Nothing succeeded between the reviewed creation and the release, so it closed that one.
  if (history.find((entry) => entry.err === null)?.signature === release.reviewedCreation)
    return release.reviewedCreation;
  const newest = await newestParEvent(env, client, request, history, reads);
  return newest !== null &&
    newest.event.kind === "redemptionRequested" &&
    newest.event.owner === release.owner &&
    newest.event.intermediateAmount === release.amount
    ? newest.signature
    : null;
}

export async function findClosingParEventInHistoryPage(
  env: Env,
  rpc: HistoryRpc,
  request: ParLifecycleContext,
  client: Pick<EarnVaultParRedemptionProvider, "decodeParRedemptionLifecycleEvents">,
  history: readonly RawSignatureInfo[]
): Promise<ClosingParEventObservation | null> {
  return observeHistoryNewestFirst(history, async (signature) => {
    const observation = await transactionObservation(rpc, signature);
    if (!observation?.logsReadable || observation.blockTime === null) {
      throw new Error(`Par-redemption history ${signature} has no readable finalized lifecycle`);
    }
    const events = await parLifecycleEvents(env, client, request, observation);
    const event = events.find(
      (candidate) =>
        (candidate.kind === "redemptionCancelled" || candidate.kind === "redemptionFulfilled") &&
        String(candidate.requestAddress) === request.request_address
    );
    return event?.kind === "redemptionCancelled" || event?.kind === "redemptionFulfilled"
      ? { signature, event, slot: observation.slot }
      : null;
  });
}

async function findClosingParEvent(
  env: Env,
  rpc: HistoryRpc,
  request: ParLifecycleContext & Pick<EarnVaultWithdrawalRequestRow, "created_at">,
  client: EarnVaultParRedemptionProvider
): Promise<ClosingParEventObservation | null> {
  // The address is reused, and only time says which cycle a close belongs to when this request's
  // own creation is missing from the history.
  const createdAt = parseStoredTimestamp(request.created_at);
  if (Number.isNaN(createdAt))
    throw new Error(`Par redemption ${request.id} has an unreadable creation time`);
  const notBefore = Math.floor(createdAt / 1_000) - CREATION_CLOCK_SKEW_SECONDS;
  let before: Signature | undefined;
  for (let page = 0; page < CLOSING_HISTORY_MAX_PAGES; page += 1) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- pagination follows newest-first history to the known request-creation boundary.
    const history = await historySinceCreation(rpc, request, before, notBefore);
    const closing = await findClosingParEventInHistoryPage(env, rpc, request, client, history);
    // A history entry can lack its time, so the receipt's own decides whose close this is.
    if (closing) return Number(closing.event.occurredAt) < notBefore ? null : closing;
    if (history.length < CLOSING_HISTORY_PAGE_SIZE) return null;
    const oldest = history.at(-1)?.signature;
    if (!oldest) return null;
    before = oldest as Signature;
  }
  throw new Error(
    `Par redemption ${request.id} closing history exceeded ${CLOSING_HISTORY_MAX_PAGES} pages`
  );
}
