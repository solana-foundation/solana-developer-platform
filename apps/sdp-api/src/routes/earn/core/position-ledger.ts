import {
  addDecimalAmounts,
  subtractDecimalAmounts,
  sumDecimalAmounts,
} from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { type EarnPositionAttribution, LIVE_READ_LEDGER_MARGIN_MS } from "@sdp/types/earn-core";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import type {
  EarnMovementsRepository,
  EarnPositionRow,
  PositionAccountingEvent,
  PositionLedgerTotals,
  PositionObservation,
} from "@/db/repositories/earn-movements.repository";
import { internalError } from "@/lib/errors";
import type { HydratedVaultPositionValue } from "@/routes/earn/handlers/vault-position-hydration";
import { replayPosition, requiresSharedReplay } from "./position-attribution";

/**
 * A holding's settled principal as two unsigned ledger sums in its deposit
 * token: finalized deposits and observed withdrawal payouts. Keeping both
 * keeps `costBasis` and `earned` exact, since the decimal helpers take
 * unsigned inputs and either figure can be negative.
 */
export interface EarnSettledPrincipal {
  periodStartedAt?: string;
  attribution?: EarnPositionAttribution;
  deposits: string;
  payouts: string;
  /** The ledger changed too close to the live read for its value to be trusted. */
  changedNearLiveRead: boolean;
}

interface HoldingClaim {
  events: readonly PositionAccountingEvent[];
  tokenDecimals: number;
  sharedHolding: boolean;
  preparedOwnerTransaction: boolean;
  changedNearLiveRead: boolean;
}

/** A single claim is reconciled once. Shared holdings need all claims for their summary. */
export interface EarnPositionPrincipal {
  claim: HoldingClaim;
  principal: EarnSettledPrincipal | null;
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
  totals: PositionLedgerTotals | undefined,
  tokenMint: string | null
): HoldingClaim | null {
  const token = tokenMint === null ? undefined : WELL_KNOWN_TOKEN_BY_MINT.get(tokenMint);
  if (
    !token ||
    totals === undefined ||
    totals.unvaluedDepositCount > 0 ||
    totals.unvaluedWithdrawalCount > 0 ||
    totals.unsettledMovementCount > 0 ||
    totals.openWithdrawalRequestCount > 0
  )
    return null;
  return {
    tokenDecimals: token.decimals,
    events: totals.events,
    sharedHolding:
      totals.sharedHolding || requiresSharedReplay(totals.events, totals.siblingEvents),
    preparedOwnerTransaction: totals.preparedOwnerTransaction,
    changedNearLiveRead: totals.recentChangeCount > 0,
  };
}

/** Observations can outlive a period whose profit cannot be priced. */
export function replayHolding(
  claims: readonly HoldingClaim[],
  live: HydratedVaultPositionValue | undefined
): {
  principal: EarnSettledPrincipal | null;
  observation?: Omit<PositionObservation, "positionId">;
} {
  const first = claims[0];
  if (!first || (claims.length === 1 && first.sharedHolding)) return { principal: null };
  const changedNearLiveRead = claims.some((claim) => claim.changedNearLiveRead);
  const events = claims.flatMap((claim) => claim.events);
  const replay = replayPosition(
    events,
    changedNearLiveRead ? undefined : live,
    first.tokenDecimals
  );
  if (!replay || (replay.unitsChanged && claims.some((claim) => claim.preparedOwnerTransaction)))
    return { principal: null };
  const { period, observation, attribution } = replay;
  return {
    observation,
    principal: period.known
      ? {
          periodStartedAt: period.startedAt ?? undefined,
          deposits: period.deposits,
          payouts: period.payouts,
          changedNearLiveRead,
          attribution,
        }
      : null,
  };
}

export function holdingPrincipal(
  positions: readonly (EarnPositionPrincipal | null)[],
  live: HydratedVaultPositionValue | undefined
): EarnSettledPrincipal | null {
  if (positions.length === 1) return positions[0]?.principal ?? null;
  const claims: HoldingClaim[] = [];
  for (const position of positions) {
    if (!position) return null;
    claims.push(position.claim);
  }
  // With one remaining owner of this balance, an exited sibling contributes
  // no units or proceeds to the current period.
  const exclusive = positions.filter((position) => position && !position.claim.sharedHolding);
  if (exclusive.length === 1) return exclusive[0]?.principal ?? null;
  return replayHolding(claims, live).principal;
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

export interface PositionLedgerRead {
  /** Stale or unversioned evidence cannot retire a tracked holding. */
  unverified: ReadonlySet<string>;
  totals: ReadonlyMap<string, PositionLedgerTotals>;
  principals: ReadonlyMap<string, EarnPositionPrincipal | null>;
  batch: Parameters<EarnMovementsRepository["recordPositionObservations"]>[0];
}

/**
 * One ledger read for the holdings a read returns, with an entry for each.
 * Call it after the live read, with the time that read began. SDP records
 * its sends before broadcast. A wallet broadcast can affect the balance
 * before its receipt is observed. A settlement near the read withholds
 * `earned`. Pending owner receipts withhold both figures. Holdings with
 * unknown acquisition history map to null. Customer history also requests
 * lifetime totals for tracked positions that are no longer open.
 */
export async function readSettledPrincipals(
  repository: Pick<EarnMovementsRepository, "aggregatePositionLedgers">,
  scope: { organizationId: string; environment: SdpEnvironment },
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known" | "token_mint">[],
  liveReadStartedAt: number,
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  historyIds?: readonly string[]
): Promise<PositionLedgerRead> {
  const positionIds = new Set(historyIds);
  for (const row of rows) {
    if (row.cost_basis_known !== false) positionIds.add(row.id);
  }
  // A movement created while the query runs must sort after this balance.
  const observedAt = new Date(Date.now()).toISOString();
  const totals = await repository.aggregatePositionLedgers({
    ...scope,
    positionIds: [...positionIds],
    changedSince: new Date(liveReadStartedAt - LIVE_READ_LEDGER_MARGIN_MS).toISOString(),
  });
  const { principals, observations, unverified } = reconcilePositionPrincipals(
    rows,
    liveReadStartedAt,
    live,
    totals
  );
  return {
    totals,
    principals,
    unverified,
    batch: {
      ...scope,
      readStartedAt: new Date(liveReadStartedAt).toISOString(),
      observedAt,
      observations,
    },
  };
}

/** A later HTTP response can come from a bank behind a prior read or a finalized receipt. */
function staleBalance(
  events: readonly PositionAccountingEvent[],
  live: HydratedVaultPositionValue,
  startedAt: number
) {
  return events.some((event) => {
    if (event.kind === "balance") {
      return (
        !event.at ||
        !(parseStoredTimestamp(event.at) < startedAt) ||
        !live.slots ||
        live.slots.oldest < event.newestSlot
      );
    }
    const behind = (slot: string | null | undefined) =>
      slot != null && (!live.slots || BigInt(live.slots.oldest) < BigInt(slot));
    return behind(event.slot) || ("closingSlot" in event && behind(event.closingSlot));
  });
}

/** Replay live positions without writing. The route decides when to persist the evidence. */
function reconcilePositionPrincipals(
  rows: readonly Pick<EarnPositionRow, "id" | "cost_basis_known" | "token_mint">[],
  liveReadStartedAt: number,
  live: ReadonlyMap<string, HydratedVaultPositionValue>,
  totals: ReadonlyMap<string, PositionLedgerTotals>
) {
  const principals = new Map<string, EarnPositionPrincipal | null>();
  const unverified = new Set<string>();
  const observations: (PositionObservation & { oldestSlot: number; newestSlot: number })[] = [];
  for (const row of rows) {
    const history = totals.get(row.id);
    const claim = row.cost_basis_known === false ? null : settledPrincipal(history, row.token_mint);
    const value = live.get(row.id);
    if (
      claim &&
      value &&
      (staleBalance(claim.events, value, liveReadStartedAt) ||
        (claim.sharedHolding &&
          history?.siblingEvents.some((events) => staleBalance(events, value, liveReadStartedAt))))
    ) {
      unverified.add(row.id);
    }
    if (!claim || unverified.has(row.id)) {
      principals.set(row.id, null);
      continue;
    }
    const { principal, observation } = replayHolding([claim], value);
    // An unversioned difference cannot establish the order of transfers.
    if (observation && !value?.slots) {
      unverified.add(row.id);
      principals.set(row.id, null);
      continue;
    }
    principals.set(row.id, { claim, principal });
    if (observation && value?.slots) {
      observations.push({
        positionId: row.id,
        ...observation,
        oldestSlot: value.slots.oldest,
        newestSlot: value.slots.newest,
      });
    }
  }
  return { principals, observations, unverified };
}

/** Reuse the result of reconciling an individual position against its live balance. */
export function positionPrincipalOf(
  principals: ReadonlyMap<string, EarnPositionPrincipal | null>,
  positionId: string
): EarnSettledPrincipal | null {
  return settledPrincipalOf(principals, positionId)?.principal ?? null;
}

/** One holding's entry from a principals map; a holding without one is a caller bug. */
export function settledPrincipalOf<T>(
  principals: ReadonlyMap<string, T | null>,
  positionId: string
): T | null {
  const principal = principals.get(positionId);
  if (principal === undefined) throw internalError("Earn position is missing its ledger read");
  return principal;
}
