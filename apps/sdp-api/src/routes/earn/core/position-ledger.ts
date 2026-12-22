import {
  addDecimalAmounts,
  subtractDecimalAmounts,
  sumDecimalAmounts,
  sumSignedDecimalAmounts,
} from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { type EarnPositionAttribution, LIVE_READ_LEDGER_MARGIN_MS } from "@sdp/types/earn-core";
import type {
  EarnMovementsRepository,
  EarnPositionRow,
  PositionAccountingEvent,
  PositionLedgerTotals,
  PositionObservation,
} from "@/db/repositories/earn-movements.repository";
import { internalError } from "@/lib/errors";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import { type ReplayedPosition, replayPosition } from "./position-attribution";

/**
 * A holding's settled principal as two unsigned ledger sums in its deposit
 * token: finalized deposits and observed withdrawal payouts. Keeping both
 * keeps `costBasis` and `earned` exact, since the decimal helpers take
 * unsigned inputs and either figure can be negative.
 */
export interface EarnSettledPrincipal {
  attribution?: EarnPositionAttribution;
  deposits: string;
  payouts: string;
  /** The ledger changed too close to the live read for its value to be trusted. */
  changedNearLiveRead: boolean;
}

/** Shares can only be combined within the same physical holding. */
export interface EarnPositionPrincipal extends EarnSettledPrincipal {
  settledShares: string | null;
  events?: readonly PositionAccountingEvent[];
  sharedHolding?: boolean;
  preparedOwnerTransaction?: boolean;
  replay?: ReplayedPosition | null;
}

/** What a position or total reports for its principal and yield. */
export interface EarnEarnedFigures {
  costBasis: string | null;
  earned: string | null;
}

/**
 * The principal the ledger states exactly, or null. An unvalued amount, a
 * settling movement or an open queued request means the ledger and the live
 * read describe different moments. A tracked holding with no ledger row is
 * unknown too: a missed deposit must never read as yield.
 */
export function settledPrincipal(
  totals: PositionLedgerTotals | undefined
): EarnPositionPrincipal | null {
  if (
    totals === undefined ||
    totals.unvaluedDepositCount > 0 ||
    totals.unvaluedWithdrawalCount > 0 ||
    totals.unsettledMovementCount > 0 ||
    totals.openWithdrawalRequestCount > 0
  )
    return null;
  return {
    settledShares: totals.settledShares,
    ...(totals.events && {
      events: totals.events,
      sharedHolding: totals.sharedHolding,
      preparedOwnerTransaction: totals.preparedOwnerTransaction,
    }),
    deposits: totals.finalizedDeposits,
    payouts: totals.finalizedWithdrawals,
    changedNearLiveRead: totals.recentChangeCount > 0,
  };
}

/**
 * All current adapters report token units separately from their price. A
 * wallet transfer or direct withdrawal can change those units without a
 * ledger entry. Reconcile each holding before summing different instruments.
 * A fresh settlement can legitimately postdate the balance snapshot.
 */
export function holdingPrincipal(
  claims: readonly (EarnPositionPrincipal | null)[],
  live: HydratedVaultPositionValue | string | undefined
): EarnSettledPrincipal | null {
  const liveShares = typeof live === "string" ? live : live?.shares;
  if (claims.some((claim) => !claim)) return null;
  if (claims.length === 1 && claims[0]?.sharedHolding) return null;
  if (claims.length > 0 && claims.every((claim) => claim?.events !== undefined)) {
    const changedNearLiveRead = claims.some((c) => c?.changedNearLiveRead);
    const replay =
      claims.length === 1 && claims[0]?.replay !== undefined
        ? claims[0].replay
        : replayPosition(
            claims.flatMap((c) => c?.events ?? []),
            changedNearLiveRead || typeof live === "string" ? undefined : live
          );
    if (!replay?.period.known) return null;
    if (replay.observation && claims.some((c) => c?.preparedOwnerTransaction)) return null;
    return {
      deposits: replay.period.deposits,
      payouts: replay.period.payouts,
      changedNearLiveRead,
      attribution: replay.attribution,
    };
  }
  // Aggregate-only histories have no evidence for intermediate ownership.
  if (typeof live === "object" && live.parIntermediate) return null;
  const principal = claims.length === 1 ? claims[0] : combineSettledPrincipals(claims);
  if (!principal || liveShares === undefined || principal.changedNearLiveRead) return principal;
  const shares = [];
  for (const claim of claims) {
    if (claim?.settledShares == null) return null;
    shares.push(claim.settledShares);
  }
  return sumSignedDecimalAmounts([...shares, `-${liveShares}`]) === "0" ? principal : null;
}

/** The principal of several holdings together, or null when any one is unknown. */
export function combineSettledPrincipals(
  principals: readonly (EarnSettledPrincipal | null)[]
): EarnSettledPrincipal | null {
  const known: EarnSettledPrincipal[] = [];
  for (const principal of principals) {
    if (principal === null) return null;
    known.push(principal);
  }
  return {
    deposits: sumDecimalAmounts(known.map((principal) => principal.deposits)),
    payouts: sumDecimalAmounts(known.map((principal) => principal.payouts)),
    changedNearLiveRead: known.some((principal) => principal.changedNearLiveRead),
  };
}

/**
 * `costBasis` is deposits minus payouts, exact at the ledger read. `earned`
 * is the live value plus payouts minus deposits, the same figure as value
 * minus `costBasis`. It is null when the live value is unavailable or the
 * ledger changed too close to the live read.
 */
export function earnedFigures(
  principal: EarnSettledPrincipal | null,
  liveValue: string | undefined
): EarnEarnedFigures {
  if (principal === null) return { costBasis: null, earned: null };
  return {
    costBasis: subtractDecimalAmounts(principal.deposits, principal.payouts),
    earned:
      liveValue === undefined || principal.changedNearLiveRead
        ? null
        : subtractDecimalAmounts(
            addDecimalAmounts(liveValue, principal.payouts),
            principal.deposits
          ),
  };
}

/**
 * One ledger read for the holdings a read returns, with an entry for each.
 * Call it after the live read, with the time that read began. SDP records
 * its sends before broadcast. A wallet broadcast can affect the balance
 * before its receipt is observed. A settlement near the read withholds
 * `earned`. Pending owner receipts withhold both figures. Holdings with
 * unknown acquisition history skip the query and map to null.
 */
export async function readSettledPrincipals(
  repository: Pick<
    EarnMovementsRepository,
    "aggregatePositionLedgers" | "recordPositionObservations"
  >,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known">[],
  liveReadStartedAt: number,
  live: ReadonlyMap<string, HydratedVaultPositionValue>
): Promise<ReadonlyMap<string, EarnPositionPrincipal | null>> {
  const tracked = rows.filter((row) => row.cost_basis_known !== false);
  const totals = await repository.aggregatePositionLedgers({
    ...scope,
    positionIds: [...new Set(tracked.map((row) => row.id))],
    changedSince: new Date(liveReadStartedAt - LIVE_READ_LEDGER_MARGIN_MS).toISOString(),
  });
  return reconcilePositionPrincipals(repository, scope, rows, liveReadStartedAt, live, totals);
}

/** Reuse the same aggregate when customer history also needs gross lifetime movements. */
export async function reconcilePositionPrincipals(
  repository: Pick<EarnMovementsRepository, "recordPositionObservations">,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known">[],
  liveReadStartedAt: number,
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  totals: ReadonlyMap<string, PositionLedgerTotals>
) {
  const result = new Map<string, EarnPositionPrincipal | null>();
  const observations: PositionObservation[] = [];
  const observedAt = new Date(Date.now()).toISOString();
  for (const row of rows) {
    const principal = row.cost_basis_known === false ? null : settledPrincipal(totals.get(row.id));
    result.set(row.id, principal);
    // Never infer an outside transfer from a pending, stale or partial read,
    // or from another claim on the same physical holding.
    if (!principal?.events) continue;
    const stale = principal.events.some(
      (e) => e.kind === "balance" && Date.parse(e.at) >= liveReadStartedAt
    );
    principal.changedNearLiveRead ||= stale;
    if (principal.sharedHolding) continue;
    principal.replay = replayPosition(
      principal.events,
      principal.changedNearLiveRead ? undefined : live.get(row.id)
    );
    if (principal.replay?.observation && principal.preparedOwnerTransaction) {
      principal.replay = null;
    }
    if (principal.replay?.observation) {
      observations.push({ positionId: row.id, ...principal.replay.observation });
    }
  }
  if (observations.length) {
    const recorded = await repository.recordPositionObservations({
      ...scope,
      readStartedAt: new Date(liveReadStartedAt).toISOString(),
      observedAt,
      observations,
    });
    // A concurrent writer won the position lock with an overlapping read.
    // This snapshot cannot establish ownership relative to that observation.
    for (const { positionId } of observations) {
      if (!recorded.has(positionId)) result.set(positionId, null);
    }
  }
  return result;
}

/** One holding's entry from a principals map; a holding without one is a caller bug. */
export function settledPrincipalOf<T extends EarnSettledPrincipal>(
  principals: ReadonlyMap<string, T | null>,
  positionId: string
): T | null {
  const principal = principals.get(positionId);
  if (principal === undefined) throw internalError("Earn position is missing its ledger read");
  return principal;
}
