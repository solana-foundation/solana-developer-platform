import type { Operation, OperationSource, OperationStatusFilter } from "@sdp/types/operations";
import type { ActivityScope } from "@sdp/types/unified-transactions";
import type { EarnOperationsQuery } from "@/lib/earn-client";
import {
  type EarnMovement,
  type EarnMovementWord,
  earnMovementStatus,
} from "./earn-movement-status";

/** Activity lists 25 movements a page. */
export const EARN_MOVEMENTS_PAGE_SIZE = 25;

/** The Activity tab's Filter: Direction, Status, Strategy and Wallet. */
export interface EarnMovementQuery {
  /** Direction: deposits or withdrawals. */
  kind?: Operation["kind"];
  /** Where a movement stands, as its word reads (`earnMovementStatus`). */
  word?: EarnMovementWord;
  strategyId?: string;
  /** A custody wallet by its SDP id, or a customer's by its address. */
  wallet?: OperationSource;
}

/** A wallet as the operations list takes one: `EarnMovementQuery.wallet`, its keys optional. */
type EarnMovementWalletFilter = Pick<EarnOperationsQuery, "walletId" | "ownerAddress">;

/**
 * Movement history the operations list narrows on the server: the stored status (`movement` for
 * every one), the direction, the strategy and the wallet. `word` never reaches the API: several
 * words share one stored status, so the reader counts the rows it names to know when a page is
 * full.
 */
export interface EarnMovementHistoryFilter extends EarnMovementWalletFilter {
  scope?: ActivityScope;
  kind?: Operation["kind"];
  status: Extract<
    OperationStatusFilter,
    "active" | "movement" | "completed" | "failed" | "cancelled"
  >;
  strategyId?: string;
  word?: EarnMovementWord;
}

/**
 * The active work of one strategy, one wallet or both, read for its ids: the feed holds every
 * active row's status.
 */
export interface EarnMovementActiveFilter extends EarnMovementWalletFilter {
  kind?: Operation["kind"];
  strategyId?: string;
}

/** What a word asks of the stored row: in flight (the feed's active set), or a final status. */
const WORD_READS = {
  depositing: { kind: "earn.deposit", status: "active" },
  deposited: { kind: "earn.deposit", status: "completed" },
  depositFailed: { kind: "earn.deposit", status: "failed" },
  expired: { status: "failed" },
  withdrawing: { kind: "earn.withdraw", status: "active" },
  recovering: { kind: "earn.withdraw", status: "active" },
  withdrawn: { kind: "earn.withdraw", status: "completed" },
  withdrawalFailed: { kind: "earn.withdraw", status: "failed" },
  sharesReturned: { kind: "earn.withdraw", status: "cancelled" },
  recovered: { kind: "earn.withdraw", status: "completed" },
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
 * - `active`, the ids of a strategy's or wallet's active work, since a withdrawal names either
 *   only once SDP records a movement for it (the feed still says where each one stands).
 *
 * A direction its word contradicts (Deposit and Withdrawn) can match nothing, so it reads nothing.
 *
 * @param query - The Filter.
 * @param scope - Whose movements Activity lists.
 * @returns The reads, null where the feed answers alone; `never` when nothing can match.
 */
export function earnMovementReads(
  query: EarnMovementQuery,
  scope: ActivityScope = "organization"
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
  const narrowing: EarnMovementActiveFilter = {
    kind,
    strategyId: query.strategyId,
    ...query.wallet,
  };
  const history: EarnMovementHistoryFilter = {
    ...narrowing,
    status: word?.status ?? "movement",
    word: query.word,
  };
  // The live treasury feed must never seed a customer or combined page.
  if (scope !== "organization") {
    return { history: { scope, ...history }, active: null, never: false };
  }
  const active = query.strategyId === undefined && query.wallet === undefined ? null : narrowing;
  if (word?.status === "active") return { history: null, active, never: false };
  if (word === undefined && kind === undefined && active === null) {
    return { history: null, active: null, never: false };
  }
  return { history, active, never: false };
}

/**
 * Whether a row's direction and word match a history read's: what the reader counts toward a
 * full page, the server having narrowed the strategy, wallet and stored status already.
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
 * The strategy and wallet a row names itself, where it does: a deposit's, or what SDP recorded for
 * a withdrawal. One not yet recorded names neither, so the list asks the API instead.
 */
function namedHolding(
  operation: Pick<Operation, "intent" | "result">
): { strategyId?: string; source: OperationSource } | null {
  return operation.intent.kind === "earn.deposit" ? operation.intent : operation.result;
}

function isSameWallet(left: OperationSource, right: OperationSource): boolean {
  if ("walletId" in left) return "walletId" in right && left.walletId === right.walletId;
  return "ownerAddress" in right && left.ownerAddress === right.ownerAddress;
}

/**
 * Whether a movement belongs in the list a query asks for. The word is read from the row as SDP
 * projects it now, never from the stored status a server filter matched, so a row whose
 * observation moved on since a read leaves the list it no longer fits.
 *
 * @param operation - The movement.
 * @param query - The Filter.
 * @param listedIds - Every row the API listed under the query's strategy and wallet, whatever the
 *   row names itself.
 * @returns Whether the row is listed.
 */
export function matchesEarnMovementQuery(
  operation: EarnMovement,
  query: EarnMovementQuery,
  listedIds: ReadonlySet<string>
): boolean {
  if (!matchesEarnMovementHistory(operation, query)) return false;
  if (listedIds.has(operation.id)) return true;
  const named = namedHolding(operation);
  return (
    (query.strategyId === undefined || named?.strategyId === query.strategyId) &&
    (query.wallet === undefined || (named !== null && isSameWallet(named.source, query.wallet)))
  );
}

/** Whether a query narrows the list at all. */
export function isEarnMovementQueryActive(query: EarnMovementQuery): boolean {
  return (
    query.kind !== undefined ||
    query.word !== undefined ||
    query.strategyId !== undefined ||
    query.wallet !== undefined
  );
}
