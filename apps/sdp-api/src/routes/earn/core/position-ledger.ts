import {
  addDecimalAmounts,
  subtractDecimalAmounts,
  sumDecimalAmounts,
} from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type {
  EarnMovementsRepository,
  EarnPositionRow,
  WalletMovementTotals,
} from "@/db/repositories/earn-movements.repository";
import { internalError } from "@/lib/errors";

/**
 * How long before a live read began a ledger change still withholds
 * `earned`. A movement that settled in that window, or during the read, may
 * be missing from a balance an endpoint a few slots behind served, and
 * counting it would invent a loss or a gain. The margin also absorbs clock
 * skew between the API and the database that stamps `updated_at`.
 */
export const LIVE_READ_LEDGER_MARGIN_MS = 30_000;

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
  totals: WalletMovementTotals | undefined
): EarnSettledPrincipal | null {
  if (
    totals === undefined ||
    totals.unvaluedDepositCount > 0 ||
    totals.unvaluedWithdrawalCount > 0 ||
    totals.unsettledMovementCount > 0 ||
    totals.openWithdrawalRequestCount > 0
  )
    return null;
  return {
    deposits: totals.finalizedDeposits,
    payouts: totals.finalizedWithdrawals,
    changedNearLiveRead: totals.recentChangeCount > 0,
  };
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
 * Call it after their live read, with the time that read began: SDP records
 * a movement before broadcasting it, so every movement the live value
 * reflects already has a row and is either counted or still settling, and
 * one that settled near the read withholds `earned`. Holdings with unknown
 * acquisition history, discovered ones included, skip the query and map to
 * null, so every position surface reads them as unknown from this decision.
 */
export async function readSettledPrincipals(
  repository: Pick<EarnMovementsRepository, "aggregateWalletMovements">,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known">[],
  liveReadStartedAt: number
): Promise<ReadonlyMap<string, EarnSettledPrincipal | null>> {
  const tracked = rows.filter((row) => row.cost_basis_known !== false);
  const totals = await repository.aggregateWalletMovements({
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
export function settledPrincipalOf(
  principals: ReadonlyMap<string, EarnSettledPrincipal | null>,
  positionId: string
): EarnSettledPrincipal | null {
  const principal = principals.get(positionId);
  if (principal === undefined) throw internalError("Earn position is missing its ledger read");
  return principal;
}
