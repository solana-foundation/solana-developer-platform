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

/**
 * A holding's settled principal as two unsigned ledger sums in its deposit
 * token: finalized deposits and observed withdrawal payouts. Keeping both
 * keeps `costBasis` and `earned` exact, since the decimal helpers take
 * unsigned inputs and either figure can be negative.
 */
export interface EarnSettledPrincipal {
  deposits: string;
  payouts: string;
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
  return { deposits: totals.finalizedDeposits, payouts: totals.finalizedWithdrawals };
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
  };
}

/**
 * `costBasis` is deposits minus payouts. `earned` is the live value plus
 * payouts minus deposits, the same figure as value minus `costBasis`, and is
 * null when the live value is unavailable.
 */
export function earnedFigures(
  principal: EarnSettledPrincipal | null,
  liveValue: string | undefined
): EarnEarnedFigures {
  if (principal === null) return { costBasis: null, earned: null };
  return {
    costBasis: subtractDecimalAmounts(principal.deposits, principal.payouts),
    earned:
      liveValue === undefined
        ? null
        : subtractDecimalAmounts(
            addDecimalAmounts(liveValue, principal.payouts),
            principal.deposits
          ),
  };
}

/**
 * One ledger read for the tracked holdings a read returns. Call it after
 * their live read: SDP records a movement before broadcasting it, so every
 * movement the live value reflects already has a row and is either counted
 * or still settling. Holdings with unknown acquisition history are left out
 * and read as unknown.
 */
export async function readSettledPrincipals(
  repository: Pick<EarnMovementsRepository, "aggregateWalletMovements">,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly EarnPositionRow[],
  discoveredIds?: ReadonlySet<string>
): Promise<Map<string, EarnSettledPrincipal | null>> {
  const tracked = rows.filter(
    (row) => row.cost_basis_known !== false && !discoveredIds?.has(row.id)
  );
  const totals = await repository.aggregateWalletMovements({
    ...scope,
    positionIds: [...new Set(tracked.map((row) => row.id))],
  });
  return new Map(tracked.map((row) => [row.id, settledPrincipal(totals.get(row.id))]));
}
