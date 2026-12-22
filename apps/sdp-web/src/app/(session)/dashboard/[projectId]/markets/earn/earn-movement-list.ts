import type { Operation, OperationStatusFilter } from "@sdp/types/operations";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import {
  type EarnMovement,
  type EarnMovementWord,
  earnMovementStatus,
} from "./earn-movement-status";

/** Activity lists 25 movements a page. */
export const EARN_MOVEMENTS_PAGE_SIZE = 25;

/** The Activity tab's Filter (Direction, Status, Strategy) and search. */
export interface EarnMovementQuery {
  /** Direction: deposits or withdrawals. */
  kind?: Operation["kind"];
  /** Where a movement stands, as its word reads (`earnMovementStatus`). */
  word?: EarnMovementWord;
  strategyId?: string;
  search: string;
}

/** The URL fields a switch to unfiltered Activity must reset. */
export function earnActivityParams(query: EarnMovementQuery, page = 1) {
  return {
    [EARN_MOVEMENT_PARAM]: null,
    activityKind: query.kind ?? null,
    activityStatus: query.word ?? null,
    activityStrategy: query.strategyId ?? null,
    activitySearch: query.search || null,
    activityPage: activityPageParam(page),
  };
}

export function activityPageParam(page: number) {
  return page > 1 ? String(page) : null;
}

/**
 * Movement history the operations list narrows on the server: the stored status (`movement` for
 * every one), the direction and the strategy. `word` never reaches the API: several words share
 * one stored status, so the reader counts the rows it names to know when a page is full.
 */
export interface EarnMovementHistoryFilter {
  scope?: import("@sdp/types/unified-transactions").ActivityScope;
  kind?: Operation["kind"];
  status: Extract<
    OperationStatusFilter,
    "active" | "movement" | "completed" | "failed" | "cancelled"
  >;
  strategyId?: string;
  word?: EarnMovementWord;
}

/** The active work of one strategy, read for its ids: the feed holds every active row's status. */
export interface EarnMovementActiveFilter {
  kind?: Operation["kind"];
  strategyId: string;
}

/** What a word asks of the stored row: in flight (the feed's active set), or a final status. */
const WORD_READS = {
  depositing: { kind: "earn.deposit", status: "active" },
  depositPending: { kind: "earn.deposit", status: "active" },
  deposited: { kind: "earn.deposit", status: "completed" },
  depositFailed: { kind: "earn.deposit", status: "failed" },
  expired: { status: "failed" },
  withdrawing: { kind: "earn.withdraw", status: "active" },
  withdrawalPending: { kind: "earn.withdraw", status: "active" },
  withdrawalExpired: { kind: "earn.withdraw", status: "active" },
  withdrawn: { kind: "earn.withdraw", status: "completed" },
  withdrawalFailed: { kind: "earn.withdraw", status: "failed" },
  cancelling: { kind: "earn.withdraw", status: "active" },
  cancelled: { status: "cancelled" },
} as const satisfies Record<
  EarnMovementWord,
  {
    kind?: Operation["kind"];
    status: "active" | EarnMovementHistoryFilter["status"];
  }
>;

/**
 * The reads a query needs beyond the shared feed, which holds every active operation and the
 * newest history:
 * - `history`, final rows narrowed on the server, a page at a time, for any filter but an
 *   in-flight word, which the feed's active set answers whole;
 * - `active`, the ids of a strategy's active work, since a withdrawal names its strategy only
 *   once SDP records a movement for it (the feed still says where each one stands).
 *
 * A direction its word contradicts (Deposit and Withdrawn) can match nothing, so it reads nothing.
 * Search never reads: it covers the rows loaded.
 *
 * @param query - The Filter and search.
 * @returns The reads, null where the feed answers alone; `never` when nothing can match.
 */
export function earnMovementReads(
  query: EarnMovementQuery,
  scope: import("@sdp/types/unified-transactions").ActivityScope = "organization"
): {
  history: EarnMovementHistoryFilter | null;
  active: EarnMovementActiveFilter | null;
  never: boolean;
} {
  const word = query.word === undefined ? undefined : WORD_READS[query.word];
  const wordKind = word && "kind" in word ? word.kind : undefined;
  if (query.kind !== undefined && wordKind !== undefined && query.kind !== wordKind) {
    return { history: null, active: null, never: true };
  }
  const kind = query.kind ?? wordKind;
  const { strategyId } = query;
  // The live treasury feed must never seed a customer or combined page.
  if (scope !== "organization")
    return {
      history: { scope, kind, status: word?.status ?? "movement", strategyId, word: query.word },
      active: null,
      never: false,
    };
  const active = strategyId === undefined ? null : { kind, strategyId };
  if (word?.status === "active") return { history: null, active, never: false };
  if (word === undefined && kind === undefined && strategyId === undefined) {
    return { history: null, active: null, never: false };
  }
  return {
    history: { kind, status: word?.status ?? "movement", strategyId, word: query.word },
    active,
    never: false,
  };
}

/**
 * Whether a row's direction and word match a history read's: what the reader counts toward a
 * full page, the server having narrowed the strategy and stored status already.
 */
export function matchesEarnMovementHistory(
  operation: EarnMovement,
  filter: Pick<EarnMovementHistoryFilter, "kind" | "word">
): boolean {
  return (
    (filter.kind === undefined || operation.kind === filter.kind) &&
    (filter.word === undefined || earnMovementStatus(operation).word === filter.word)
  );
}

/**
 * The strategy a row names itself, where it does: a deposit's, or the one SDP recorded for a
 * withdrawal. A withdrawal not yet recorded names none, so the list asks the API instead.
 */
function namedStrategyId(operation: Pick<Operation, "intent" | "result">): string | undefined {
  return operation.intent.kind === "earn.deposit"
    ? operation.intent.strategyId
    : operation.result?.strategyId;
}

/**
 * Whether a movement belongs in the list a query asks for. The word is read from the row as SDP
 * projects it now, never from the stored status a server filter matched, so a row whose
 * observation moved on since a read leaves the list it no longer fits.
 *
 * @param operation - The movement.
 * @param query - The Filter and search.
 * @param context - `strategyIds` holds every row the API listed under the query's strategy;
 *   `searchText` is what search reads in a row.
 * @returns Whether the row is listed.
 */
export function matchesEarnMovementQuery(
  operation: EarnMovement,
  query: EarnMovementQuery,
  context: { strategyIds: ReadonlySet<string>; searchText: (operation: EarnMovement) => string }
): boolean {
  if (!matchesEarnMovementHistory(operation, query)) return false;
  if (
    query.strategyId !== undefined &&
    namedStrategyId(operation) !== query.strategyId &&
    !context.strategyIds.has(operation.id)
  ) {
    return false;
  }
  const needle = query.search.trim().toLocaleLowerCase();
  return needle === "" || context.searchText(operation).toLocaleLowerCase().includes(needle);
}

/** Whether a query narrows the list at all. */
export function isEarnMovementQueryActive(query: EarnMovementQuery): boolean {
  return (
    query.kind !== undefined ||
    query.word !== undefined ||
    query.strategyId !== undefined ||
    query.search.trim() !== ""
  );
}
