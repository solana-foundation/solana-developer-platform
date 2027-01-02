import { supportsProviderSettlement } from "@sdp/earn/capabilities";
import { ProviderSettlementMismatchError } from "@sdp/earn/errors";
import type {
  EarnProviderSettlementCandidate,
  EarnProviderSettlementProvider,
} from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { type FetchedTransaction, getTransaction, tokenBalanceEvidence } from "@sdp/rpc/solana";
import { acceptTokenAmount, formatDecimalAmount } from "@sdp/solana/amount";
import {
  EARN_DELIVERY_INVESTIGATION_SECONDS,
  type EarnProviderSettlement,
  type EarnProviderSettlementObservation,
  providerReportStatusFromData,
} from "@sdp/types/earn-provider-orders";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { signature } from "@solana/kit";
import { getDb } from "@/db/client";
import {
  createPostgresEarnMovementsRepository,
  type EarnMovementRow,
  type EarnMovementsRepository,
  type EarnPositionRow,
} from "@/db/repositories/earn-movements.repository";
import { EARN_MINUTE_SWEEP_BUDGET_MS } from "@/db/repositories/earn-observation-claims";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { resolveEarnExecutionClient } from "./execution-registry";
import { recordNetworkFee } from "./network-fees";
import { earnRuntime } from "./runtime";
import { createVaultDeadline } from "./vault-deadline";

/** Provider correlation is necessary; an unrelated wallet balance change never settles an order. */
export function verifyProviderDelivery(
  movement: EarnMovementRow,
  position: EarnPositionRow,
  candidate: EarnProviderSettlementCandidate,
  tx: FetchedTransaction,
  sourceFinalizedSlot: bigint
): EarnProviderSettlement | null {
  const owner =
    movement.direction === "deposit" ? movement.source_address : movement.destination_address;
  const expectedMint = movement.direction === "deposit" ? position.share_mint : position.token_mint;
  if (
    !owner ||
    !expectedMint ||
    !movement.vault_address ||
    candidate.sourceSignature !== movement.signature ||
    candidate.owner !== owner ||
    candidate.tokenMint !== expectedMint ||
    !candidate.destinationSignature
  )
    throw new ProviderSettlementMismatchError(
      "identity_mismatch",
      "Provider settlement identity differs from its recorded intent"
    );
  if (!tx.executionResultKnown) return pendingDelivery(movement, "execution_metadata_missing");
  if (
    tx.err !== null ||
    tx.slot <= sourceFinalizedSlot ||
    !tx.accountKeys.includes(candidate.requiredAccount) ||
    !tx.instructions.some((ix) => ix.programId === candidate.programAddress)
  )
    throw new ProviderSettlementMismatchError(
      "identity_mismatch",
      "Finalized provider receipt does not prove delivery after its source transaction"
    );
  const evidence = tokenBalanceEvidence(tx, { mint: expectedMint, owner });
  if ("reason" in evidence) {
    switch (evidence.reason) {
      case "token_metadata_missing":
      case "token_owner_missing":
        return pendingDelivery(movement, evidence.reason);
      case "token_identity_changed":
        throw new ProviderSettlementMismatchError(
          "identity_mismatch",
          "Finalized provider receipt changed the recipient account's owner or mint"
        );
      case "token_metadata_inconsistent":
        throw new ProviderSettlementMismatchError(
          "identity_mismatch",
          "Finalized provider receipt has inconsistent token balances"
        );
      default: {
        const unhandled: never = evidence.reason;
        throw new Error(`Unhandled provider receipt problem: ${unhandled}`);
      }
    }
  }
  const { delta } = evidence;
  if (delta === null)
    throw new ProviderSettlementMismatchError(
      "identity_mismatch",
      "Finalized provider receipt has no credit for the recorded owner and mint"
    );
  if (delta.baseUnits <= 0n)
    throw new ProviderSettlementMismatchError(
      "identity_mismatch",
      "Finalized provider receipt has an observed non-positive credit for the recorded owner and mint"
    );
  if (
    candidate.expectedAmount !== undefined &&
    acceptTokenAmount(candidate.expectedAmount, delta.decimals, { positive: true }).baseUnits !==
      delta.baseUnits
  )
    return pendingDelivery(movement, "provider_amount_mismatch");
  return {
    outcome: "delivered",
    sourceSignature: candidate.sourceSignature,
    destinationSignature: candidate.destinationSignature,
    ownerAddress: owner,
    providerReference: movement.vault_address,
    tokenMint: expectedMint,
    amount: formatDecimalAmount(delta.baseUnits, delta.decimals),
    observedSlot: tx.slot.toString(),
  };
}

/** Independent from chain-leg polling: source finality leaves the economic obligation open. */
export async function reconcileEarnProviderOrders(env: Env): Promise<void> {
  const { environment } = currentClusterScope();
  const clients = new Map<string, EarnProviderSettlementProvider>();
  for (const provider of EARN_PROVIDERS) {
    const client = settlementClient(env, provider);
    if (client !== null) clients.set(provider, client);
  }
  if (clients.size === 0) return;
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const failures: Error[] = [];
  const stopAtMs = Date.now() + EARN_MINUTE_SWEEP_BUDGET_MS;
  // Claim only the item about to be processed. A stalled provider cannot consume
  // another item's lease; crashes retry at the next check with no signing or sending.
  for (let count = 0; count < 128 && Date.now() < stopAtMs; count++) {
    const [movement] = await ledger.claimProviderOrderMovements({
      environment,
      providers: [...clients.keys()],
      limit: 1,
    });
    if (movement === undefined) break;
    try {
      await reconcileProviderOrder(env, ledger, movement);
    } catch (cause) {
      if (cause instanceof ProviderSettlementMismatchError) {
        const held = await ledger.holdProviderOrderMovement({
          movementId: movement.id,
          organizationId: movement.organization_id,
          projectId: movement.project_id,
          environment,
          hold: {
            reason: cause.reason,
            message: cause.message,
            observedAt: new Date().toISOString(),
          },
        });
        if (held !== null)
          getLogger().error(
            {
              movementId: movement.id,
              provider: movement.provider,
              environment,
              event: "earn_provider_settlement_mismatch",
              reason: cause.reason,
              amounts: cause.amounts,
              error: cause,
            },
            "Earn provider settlement held for investigation"
          );
        continue;
      }
      getLogger().error(
        {
          movementId: movement.id,
          provider: movement.provider,
          event: "earn_provider_settlement_failed",
          environment,
        },
        "Earn provider settlement could not be verified"
      );
      failures.push(new Error(`Provider settlement failed for ${movement.id}`, { cause }));
    }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Earn provider settlement reconciliation failed");
}

/** One claimed obligation; no signing, dispatch, or new provider order is permitted. */
async function reconcileProviderOrder(
  env: Env,
  ledger: EarnMovementsRepository,
  movement: EarnMovementRow
): Promise<void> {
  const { environment } = currentClusterScope();
  const resolved = resolveEarnExecutionClient(env, movement.provider, createVaultDeadline());
  const client = resolved !== null && supportsProviderSettlement(resolved) ? resolved : null;
  const owner =
    movement.direction === "deposit" ? movement.source_address : movement.destination_address;
  if (!client || !owner || !movement.vault_address || !movement.signature)
    throw new Error("Provider order lacks its recorded execution identity");
  const candidate = await client.readProviderSettlement(earnRuntime(env), {
    providerReference: movement.vault_address,
    owner,
    sourceSignature: movement.signature,
    direction: movement.direction,
  });
  if (candidate.observation !== undefined)
    getLogger().warn(
      {
        movementId: movement.id,
        provider: movement.provider,
        environment,
        event:
          candidate.observation.reason === "not_visible"
            ? "earn_provider_order_not_visible"
            : "earn_provider_order_pending",
        observation: candidate.observation,
      },
      "Earn provider order is not ready for settlement"
    );
  await recordProviderReport(ledger, movement, candidate.observation);
  if (candidate.phase === "recovery_required")
    getLogger().warn(
      {
        movementId: movement.id,
        provider: movement.provider,
        event: "earn_provider_order_recovery_required",
        environment,
      },
      "Earn provider order requires recovery"
    );
  if (candidate.destinationSignature === null) {
    if (candidate.observation === undefined && candidate.phase !== "recovery_required")
      pendingDelivery(movement, "destination_missing");
    return;
  }
  const rpc = createClusterRpc({ corroborateFinalizedReceipts: true });
  const tx = await getTransaction(rpc, signature(candidate.destinationSignature), "finalized");
  if (tx === null) return void pendingDelivery(movement, "destination_not_visible");
  // The slot establishes the order of the two legs, including for historical
  // rows finalized before independent receipt verification was introduced.
  const source = await getTransaction(rpc, signature(movement.signature), "finalized");
  if (source === null || !source.executionResultKnown)
    return void pendingDelivery(movement, "source_status_missing");
  await recordNetworkFee(
    env,
    { id: movement.request_id, organizationId: movement.organization_id },
    source
  );
  if (source.err !== null)
    throw new ProviderSettlementMismatchError(
      "identity_mismatch",
      "Provider settlement source transaction failed at finality"
    );
  const position = await ledger.getPositionById({
    organizationId: movement.organization_id,
    environment,
    positionId: movement.position_id,
  });
  if (!position) throw new Error("Provider order position is missing");
  const evidence = verifyProviderDelivery(movement, position, candidate, tx, source.slot);
  if (evidence === null) return;
  const observedAt = new Date().toISOString();
  await ledger.advanceVaultMovement({
    movementId: movement.id,
    organizationId: movement.organization_id,
    toStatus: "finalized",
    confirmedAt: observedAt,
    settledAt: observedAt,
    providerSettlement: evidence,
    ...(movement.direction === "deposit"
      ? { sharesOut: evidence.amount }
      : { tokenAmountSettled: evidence.amount }),
  });
}

/**
 * The status follows the provider's latest answer. A 404 more than a day after the source
 * transaction finalized makes an order `unreported`, even if an earlier lookup found it, and
 * any other answer makes it `expected`. A 403 is SDP's own access failing, which has to stay
 * overdue. The status decides nothing about settlement.
 */
async function recordProviderReport(
  ledger: EarnMovementsRepository,
  movement: EarnMovementRow,
  observation: EarnProviderSettlementObservation | undefined
): Promise<void> {
  const missing = observation?.reason === "not_visible" && observation.httpStatus === 404;
  const status = missing && isDeliveryOverdue(movement) ? "unreported" : "expected";
  if (status === providerReportStatusFromData(movement.provider_data)) return;
  const { environment } = currentClusterScope();
  const recorded = await ledger.transitionProviderReport({
    movementId: movement.id,
    organizationId: movement.organization_id,
    projectId: movement.project_id,
    environment,
    report: { status, changedAt: new Date().toISOString() },
  });
  if (recorded !== null && status === "unreported")
    getLogger().warn(
      {
        movementId: movement.id,
        provider: movement.provider,
        environment,
        event: "earn_provider_order_unreported",
      },
      "Earn provider has not reported an order a day after its source transaction"
    );
}

/** An unreadable finality time is never overdue here; the health snapshot reports it. */
function isDeliveryOverdue(movement: EarnMovementRow): boolean {
  if (movement.chain_finalized_at === null) return false;
  const dueAt =
    parseStoredTimestamp(movement.chain_finalized_at) + EARN_DELIVERY_INVESTIGATION_SECONDS * 1_000;
  return dueAt <= Date.now();
}

function settlementClient(env: Env, provider: string): EarnProviderSettlementProvider | null {
  const client = resolveEarnExecutionClient(env, provider, createVaultDeadline());
  return client !== null && supportsProviderSettlement(client) ? client : null;
}

function pendingDelivery(
  movement: EarnMovementRow,
  reason:
    | "execution_metadata_missing"
    | "token_metadata_missing"
    | "token_owner_missing"
    | "provider_amount_mismatch"
    | "destination_missing"
    | "destination_not_visible"
    | "source_status_missing"
): null {
  getLogger().warn(
    {
      event: "earn_provider_delivery_pending",
      movementId: movement.id,
      provider: movement.provider,
      environment: movement.environment,
      reason,
    },
    "Earn provider delivery lacks verifiable evidence"
  );
  return null;
}
