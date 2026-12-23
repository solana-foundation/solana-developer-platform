import {
  OPERATION_KINDS,
  type Operation,
  type OperationSource,
  type OperationStatusFilter,
  operationSourceSchema,
} from "@sdp/types/operations";
import type { ActivityScope } from "@sdp/types/unified-transactions";
import { z } from "zod";
import type { EarnOperationsQuery } from "@/lib/earn-client";
import { EARN_MOVEMENT_PARAM } from "@/lib/earn-routes";
import { earnActivityWallet, earnActivityWalletValue } from "./earn-activity-wallets";
import { movementSource } from "./earn-funding-wallets";
import {
  EARN_MOVEMENT_WORDS,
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

/** The URL fields the Filter and the page live in, which a switch to unfiltered Activity resets. */
export function earnActivityParams(query: EarnMovementQuery, page = 1) {
  return {
    [EARN_MOVEMENT_PARAM]: null,
    activityKind: query.kind ?? null,
    activityStatus: query.word ?? null,
    activityStrategy: query.strategyId ?? null,
    activityWallet: query.wallet ? earnActivityWalletValue(query.wallet) : null,
    activityPage: activityPageParam(page),
  };
}

export function activityPageParam(page: number) {
  return page > 1 ? String(page) : null;
}

/** The fields `earnActivityParams` writes. One that does not parse reads as if it were absent. */
const activityUrlSchema = z.object({
  activityKind: z.enum(OPERATION_KINDS).optional().catch(undefined),
  activityStatus: z.enum(EARN_MOVEMENT_WORDS).optional().catch(undefined),
  activityStrategy: z.string().min(1).optional().catch(undefined),
  activityWallet: z
    .string()
    .transform(earnActivityWallet)
    .pipe(operationSourceSchema)
    .optional()
    .catch(undefined),
  activityPage: z.coerce.number().int().min(1).catch(1),
});

/** What a strategy or wallet in the URL is checked against, each list undefined until read. */
interface EarnActivityOffer {
  scope: ActivityScope;
  /** The project's own shelf. */
  shelf: readonly { id: string }[] | undefined;
  /** The custody wallets. */
  wallets: readonly { id: string }[] | undefined;
}

/** The Filter and the page as the URL holds them (`readEarnActivityParams`). */
export interface EarnActivityUrl {
  query: EarnMovementQuery;
  page: number;
  /** A "View in Earn" link names a movement, which an unfiltered list turns to. */
  landing: boolean;
  /** The fields naming a strategy or wallet the Filter does not offer, to drop from the URL. */
  retired: Partial<Record<"activityStrategy" | "activityWallet", null>>;
  /** The unread list that says whether the Filter offers what the URL names. */
  waitingFor: "shelf" | "wallets" | null;
}

/**
 * Whether the Filter offers a wallet in a scope, undefined until the custody wallets are read. The
 * API refuses a wallet its scope does not list.
 */
function isWalletOffered(
  wallet: OperationSource,
  { scope, wallets }: EarnActivityOffer
): boolean | undefined {
  if ("ownerAddress" in wallet) return scope !== "organization";
  return scope === "customers" ? false : wallets?.some(({ id }) => id === wallet.walletId);
}

/**
 * Reads the Filter and the page back out of the URL (`earnActivityParams`). A strategy or wallet
 * the Filter no longer offers is left out of the query, which then opens on its first page.
 *
 * @param params - The URL's parameters.
 * @param offer - The scope, and the lists the Filter offers its strategies and wallets from.
 * @returns The Filter and the page, what to drop from the URL and what is still to be read.
 */
export function readEarnActivityParams(
  params: URLSearchParams,
  offer: EarnActivityOffer
): EarnActivityUrl {
  if (params.has(EARN_MOVEMENT_PARAM)) {
    return { query: {}, page: 1, landing: true, retired: {}, waitingFor: null };
  }
  const {
    activityKind: kind,
    activityStatus: word,
    activityStrategy: strategyId,
    activityWallet: wallet,
    activityPage: page,
  } = activityUrlSchema.parse(Object.fromEntries(params));
  const hasStrategy = strategyId === undefined || offer.shelf?.some(({ id }) => id === strategyId);
  const hasWallet = wallet === undefined || isWalletOffered(wallet, offer);
  const retired: EarnActivityUrl["retired"] = {};
  if (hasStrategy === false) retired.activityStrategy = null;
  if (hasWallet === false) retired.activityWallet = null;
  const unreadWallets = hasWallet === undefined ? "wallets" : null;
  return {
    query: {
      kind,
      word,
      strategyId: hasStrategy ? strategyId : undefined,
      wallet: hasWallet ? wallet : undefined,
    },
    page: Object.keys(retired).length === 0 ? page : 1,
    landing: false,
    retired,
    waitingFor: hasStrategy === undefined ? "shelf" : unreadWallets,
  };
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
  depositPending: { kind: "earn.deposit", status: "active" },
  deposited: { kind: "earn.deposit", status: "completed" },
  depositFailed: { kind: "earn.deposit", status: "failed" },
  expired: { status: "failed" },
  withdrawing: { kind: "earn.withdraw", status: "active" },
  withdrawalPending: { kind: "earn.withdraw", status: "active" },
  checkingOutcome: { kind: "earn.withdraw", status: "active" },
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
  // Without its position, a withdrawal not yet recorded names no wallet either.
  const source = movementSource(operation, undefined);
  const wallet = source && earnActivityWalletValue(source);
  return (
    (query.strategyId === undefined || namedStrategyId(operation) === query.strategyId) &&
    (query.wallet === undefined || wallet === earnActivityWalletValue(query.wallet))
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
