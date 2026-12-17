import {
  addDecimalAmounts,
  subtractDecimalAmounts,
  sumDecimalAmounts,
  sumSignedDecimalAmounts,
} from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { LIVE_READ_LEDGER_MARGIN_MS } from "@sdp/types/earn-core";
import type {
  EarnMovementsRepository,
  EarnPositionRow,
  PositionLedgerTotals,
} from "@/db/repositories/earn-movements.repository";
import { internalError } from "@/lib/errors";

/**
 * A holding's settled principal as two unsigned ledger sums in its deposit
 * token: finalized deposits and observed withdrawal payouts. Keeping both
 * keeps `costBasis` and `earned` exact, since the decimal helpers take
 * unsigned inputs and either figure can be negative.
 */
export interface EarnSettledPrincipal {
  deposits: string;
  payouts: string;
  /** The ledger changed too close to the live read for its value to be trusted. */
  changedNearLiveRead: boolean;
}

/** Shares can only be combined within the same physical holding. */
export interface EarnPositionPrincipal extends EarnSettledPrincipal {
  settledShares: string | null;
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
  liveShares: string | undefined
): EarnSettledPrincipal | null {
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
  repository: Pick<EarnMovementsRepository, "aggregatePositionLedgers">,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known">[],
  liveReadStartedAt: number
): Promise<ReadonlyMap<string, EarnPositionPrincipal | null>> {
  const tracked = rows.filter((row) => row.cost_basis_known !== false);
  const totals = await repository.aggregatePositionLedgers({
    ...scope,
    positionIds: [...new Set(tracked.map((row) => row.id))],
    changedSince: new Date(liveReadStartedAt - LIVE_READ_LEDGER_MARGIN_MS).toISOString(),
  });
  return new Map(
    rows.map((row) => [
      row.id,
      row.cost_basis_known === false ? null : settledPrincipal(totals.get(row.id)),
    ])
  );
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
