import {
  type CustomerLedger,
  type EarnCorePositionSummary,
  LIVE_READ_LEDGER_MARGIN_MS,
} from "@sdp/types/earn-core";
import type { DatabaseExecutor } from "@/db/client";
import { listCustomerHistory } from "@/db/repositories/earn-customer-routes.repository";
import type {
  EarnMovementsRepository,
  EarnPositionRow,
} from "@/db/repositories/earn-movements.repository";
import type { OperationScope } from "@/db/repositories/operations.repository";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import {
  holdingPrincipal,
  reconcilePositionPrincipals,
  settledPrincipal,
  settledPrincipalOf,
} from "./position-ledger";

/** A single ledger aggregation for current and historical positions. No provider reads for history. */
export async function customerHistory(
  db: DatabaseExecutor,
  repo: Pick<EarnMovementsRepository, "aggregatePositionLedgers" | "recordPositionObservations">,
  scope: OperationScope,
  current: readonly EarnPositionRow[],
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  liveReadStartedAt: number
) {
  const rows = await listCustomerHistory(db, scope);
  const totals = await repo.aggregatePositionLedgers({
    ...scope,
    positionIds: [
      ...new Set(
        [
          ...current.filter((row) => row.cost_basis_known !== false),
          ...rows.filter((row) => row.tracked),
        ].map((row) => row.id)
      ),
    ],
    changedSince: new Date(liveReadStartedAt - LIVE_READ_LEDGER_MARGIN_MS).toISOString(),
  });
  const principals = await reconcilePositionPrincipals(
    repo,
    scope,
    current,
    liveReadStartedAt,
    live,
    totals
  );
  const positions: CustomerLedger[] = rows.map((row) => {
    const ledger = row.tracked ? totals.get(row.id) : undefined;
    const value = live.get(row.id);
    const closed = row.closed_at !== null && value === undefined;
    // The dashboard shows cumulative yield across re-entries. Only a
    // recorded closure can supply a zero when there is no live snapshot.
    const reconciled =
      closed && row.cost_basis_known
        ? holdingPrincipal([settledPrincipal(ledger)], {
            shares: "0",
            withdrawableShares: "0",
            tokenValue: "0",
          })
        : value && holdingPrincipal([settledPrincipalOf(principals, row.id)], value);
    return {
      id: row.id,
      tracked: row.tracked,
      ownerAddress: row.owner_address,
      provider: row.provider,
      providerReference: row.vault_address,
      tokenMint: row.token_mint,
      label: row.display_label,
      deposits:
        ledger?.unvaluedDepositCount === 0 && (row.cost_basis_known || row.has_deposit)
          ? ledger.finalizedDeposits
          : null,
      withdrawals: ledger?.unvaluedWithdrawalCount === 0 ? ledger.finalizedWithdrawals : null,
      earned: reconciled?.attribution?.lifetimeEarned ?? null,
      pending:
        ledger !== undefined &&
        (ledger.unsettledMovementCount > 0 || ledger.openWithdrawalRequestCount > 0),
      firstActivity: row.first_activity,
      lastActivity: row.last_activity,
    };
  });
  const addresses = new Set(
    [...current, ...rows]
      .map((row) => row.owner_address)
      .filter((address): address is string => address !== null)
  );
  const refs = addresses.size
    ? await db.queryMany<{ owner_address: string; external_id: string }>(
        `SELECT owner_address, external_id FROM earn_customer_references
    WHERE status = 'active' AND organization_id = ? AND project_id = ? AND environment = ? AND owner_address = ANY(?::text[])`,
        [scope.organizationId, scope.projectId, scope.environment, [...addresses]]
      )
    : [];
  const history: EarnCorePositionSummary["customerHistory"] = {
    positions,
    references: Object.fromEntries(refs.map((row) => [row.owner_address, row.external_id])),
  };
  return { principals, history };
}
