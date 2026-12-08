import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import {
  isTerminalOperationStatus,
  isUnsuccessfulOperationStatus,
  type Operation,
} from "@sdp/types/operations";
import { compareOperationsNewestFirst } from "@/lib/earn-operations";
import type { EarnCustodyPosition } from "./earn/earn-data";
import {
  isPositiveDecimal,
  sortByOptionalDecimal,
  sumDecimalStrings,
  sumSignedDecimalStrings,
} from "./earn/earn-decimal";
import { positionDisplayName } from "./earn/earn-format";
import { type EarnMovement, isEarnMovement } from "./earn/earn-movement-status";
import { earnStrategyRateValue, earnStrategyReferenceKey } from "./earn/earn-strategy";
import {
  type HoldingsAllocation,
  isOpenVaultPosition,
  isWellKnownUsdStableMint,
  strategyPositionValue,
} from "./earn/holdings/holdings-allocation";
import { MARKETS_HELD_STRATEGY_LIMIT } from "./markets-overview-layout";

/** The movements Recent movements lists. */
const RECENT_MOVEMENT_LIMIT = 5;

/**
 * Where the overview's hero stands:
 * - `loading` until the positions, funding wallets and shelf have each read once;
 * - `failed` when the positions or wallets could not be read even once, so there is no figure;
 * - `zero` with nothing in strategies, no stablecoin to put there and nothing on the move
 *   ("Nothing at work yet");
 * - `ready` otherwise, including a funded project with nothing deposited ($0.00 in strategies).
 */
export type MarketsHeroState = "loading" | "failed" | "zero" | "ready";

/** Whether a movement is still moving money: submitted, signing, queued or settling. */
function isMovementInFlight(operation: Operation): boolean {
  return isEarnMovement(operation) && !isTerminalOperationStatus(operation.status);
}

/**
 * The hero's state, from the same summary Strategies reads and the shared movements feed.
 *
 * @param input - The summary's first-read flags, its allocation, and the feed's operations
 *   (undefined until its first read) with whether that read failed.
 * @returns Which hero the overview draws.
 */
export function resolveMarketsHeroState(input: {
  failed: boolean;
  loading: boolean;
  allocation: Pick<HoldingsAllocation, "availableCash" | "deployedValue">;
  movements: { operations: readonly Operation[] | undefined; failed: boolean };
}): MarketsHeroState {
  if (input.failed) return "failed";
  if (input.loading) return "loading";
  const { availableCash, deployedValue } = input.allocation;
  // Zero needs both figures known and empty: an unknown one may hide money, so it reads ready.
  const empty = (value: string | undefined) => value !== undefined && !isPositiveDecimal(value);
  if (!empty(deployedValue) || !empty(availableCash)) return "ready";
  // Money on the move is in neither figure: a deposit that has left the wallet but not reached
  // its position, or a withdrawal queued for payment. So zero waits for the feed, and a feed that
  // could not be read may hide one, as an unknown figure may.
  const { failed, operations } = input.movements;
  if (operations === undefined) return failed ? "ready" : "loading";
  return operations.some(isMovementInFlight) ? "ready" : "zero";
}

/** One strategy the project holds, summed across the wallets that hold it. */
export interface MarketsHeldStrategy {
  key: string;
  name: string;
  provider: string;
  /** The rate its shelf row shows (a decimal, `0.062` is 6.2%), or undefined off the shelf. */
  rate: string | undefined;
  tokenMint: string;
  /** Its value in the deposit token, or undefined when any position's value is unknown. */
  value: string | undefined;
}

/** The strategies the hero names, largest first, and what the rest hold together. */
export interface MarketsHeldStrategies {
  rows: MarketsHeldStrategy[];
  /**
   * The strategies past the named rows, in the last row's place: how many (always two or more)
   * and their dollar value when every one has it.
   */
  more: { count: number; value: string | undefined } | undefined;
}

type HeldPosition = Pick<
  EarnVaultPosition,
  | "closedAt"
  | "custodyWalletId"
  | "label"
  | "parIntermediate"
  | "provider"
  | "providerReference"
  | "shareMint"
  | "shares"
  | "tokenMint"
  | "tokenValue"
>;

/** The decimal sum of every value, or undefined when any is unknown. */
function knownSum(values: readonly (string | undefined)[]): string | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === values.length ? sumDecimalStrings(known) : undefined;
}

/**
 * The strategies the project holds through its open positions (the set "In strategies" sums),
 * one row per strategy and deposit token, largest first; an unknown value sorts last. Each row's
 * value follows Strategies' own row (`strategyPositionValue`), withheld where Strategies withholds
 * it. A strategy is named from the shelf, else by its position's own label, and its rate comes
 * from its shelf row, so a strategy off the shelf shows none.
 *
 * The hero holds `MARKETS_HELD_STRATEGY_LIMIT` rows whatever it lists, so its height never
 * changes with what loads. Past that many strategies the last row sums the rest, so the rows
 * always add up to the figure.
 *
 * @param positions - The custody-wallet positions read.
 * @param strategies - The project's own shelf.
 * @param unrecordedShareMints - The allocation's witness of holdings no position records.
 * @returns The named rows and a summary of the rest.
 */
export function heldStrategies(
  positions: readonly HeldPosition[] | undefined,
  strategies:
    | readonly Pick<
        EarnCoreStrategy,
        "currentApy" | "name" | "provider" | "providerReference" | "rate" | "shareMint"
      >[]
    | undefined,
  unrecordedShareMints: HoldingsAllocation["unrecordedShareMints"]
): MarketsHeldStrategies {
  const shelf = new Map(
    (strategies ?? []).map((strategy) => [
      earnStrategyReferenceKey(strategy.provider, strategy.providerReference),
      strategy,
    ])
  );
  const groups = new Map<string, HeldPosition[]>();
  for (const position of (positions ?? []).filter(isOpenVaultPosition)) {
    const key = JSON.stringify([position.provider, position.providerReference, position.tokenMint]);
    const group = groups.get(key);
    if (group) group.push(position);
    else groups.set(key, [position]);
  }
  const held = [...groups].flatMap(([key, group]): MarketsHeldStrategy[] => {
    const [first] = group;
    if (first === undefined) return [];
    const strategy = shelf.get(earnStrategyReferenceKey(first.provider, first.providerReference));
    const { value } = strategyPositionValue(
      {
        provider: first.provider,
        providerReference: first.providerReference,
        shareMint: strategy?.shareMint ?? first.shareMint,
      },
      group,
      unrecordedShareMints
    );
    return [
      {
        key,
        name: strategy?.name ?? positionDisplayName(first),
        provider: first.provider,
        rate: strategy ? earnStrategyRateValue(strategy) : undefined,
        tokenMint: first.tokenMint,
        value,
      },
    ];
  });
  const sorted = sortByOptionalDecimal(held, (row) => row.value, "descending");
  if (sorted.length <= MARKETS_HELD_STRATEGY_LIMIT) return { rows: sorted, more: undefined };
  const rest = sorted.slice(MARKETS_HELD_STRATEGY_LIMIT - 1);
  return {
    rows: sorted.slice(0, MARKETS_HELD_STRATEGY_LIMIT - 1),
    more: {
      count: rest.length,
      value: rest.every((row) => isWellKnownUsdStableMint(row.tokenMint))
        ? knownSum(rest.map((row) => row.value))
        : undefined,
    },
  };
}

/**
 * What the open positions have earned, in dollars: their `earned` figures summed exactly,
 * a loss included. Unknown, never zero, when any figure is unknown, any deposit token is not a
 * USD stablecoin, or two open positions share a wallet and strategy: each of those subtracts its
 * own cost basis from the one balance they share, so their figures do not add up (the API's
 * `earned` note). With nothing open there is nothing earning, so it is zero.
 *
 * @param positions - The custody-wallet positions read.
 * @returns The signed decimal total, or undefined when it cannot be stated exactly.
 */
export function earnedUsdTotal(
  positions: readonly (HeldPosition & Pick<EarnCustodyPosition, "earned">)[] | undefined
): string | undefined {
  if (positions === undefined) return undefined;
  const open = positions.filter(isOpenVaultPosition);
  if (open.length === 0) return "0";
  const holdings = new Set(
    open.map(({ custodyWalletId, provider, providerReference }) =>
      JSON.stringify([custodyWalletId, provider, providerReference])
    )
  );
  if (holdings.size < open.length) return undefined;
  const figures: string[] = [];
  for (const { earned, tokenMint } of open) {
    if (earned === null || !isWellKnownUsdStableMint(tokenMint)) return undefined;
    figures.push(earned);
  }
  return sumSignedDecimalStrings(figures);
}

/**
 * The newest movements in the shared feed, newest first. A preparation nobody submitted moved
 * nothing, so it is left out (`isEarnMovement`).
 *
 * @param operations - The shared feed's operations, or undefined before its first read.
 * @returns The movements to list, or undefined before the feed's first read.
 */
export function recentEarnMovements(
  operations: readonly Operation[] | undefined
): EarnMovement[] | undefined {
  if (operations === undefined) return undefined;
  return operations
    .filter(isEarnMovement)
    .sort(compareOperationsNewestFirst)
    .slice(0, RECENT_MOVEMENT_LIMIT);
}

/**
 * The token amount a movement row shows: what was delivered once SDP proved it, else the token
 * amount asked. Only a delivery counts, since a recovery's settled amount is the shares it
 * returned. A withdrawal asked in shares or as everything has none until it delivers, so its row
 * reads as asked (`formatIntentAmount`).
 *
 * @param operation - The movement.
 * @returns The mint and decimal value, or undefined when the movement names no token amount.
 */
export function movementTokenAmount(
  operation: Pick<Operation, "intent" | "result">
): { mint: string; value: string } | undefined {
  const { intent, result } = operation;
  if (result?.settledAmount && result.settlementOutcome === "delivered") {
    return result.settledAmount;
  }
  if (intent.kind === "earn.deposit") return intent.amount;
  return intent.amount.kind === "token" || intent.amount.kind === "intermediate"
    ? intent.amount
    : undefined;
}

/**
 * The sign a movement row's token amount carries: where the money went (a deposit leaves the
 * wallet, a withdrawal comes back to it) once it moved, or while it moves. A movement that moved
 * nothing (it failed, was cancelled, or returned what was held) reads unsigned.
 *
 * @param operation - The movement.
 * @returns "−", "+", or "" for an amount that moved nothing.
 */
export function movementAmountSign(
  operation: Pick<Operation, "intent" | "result" | "status">
): "−" | "+" | "" {
  const outcome = operation.result?.settlementOutcome ?? null;
  if (
    isUnsuccessfulOperationStatus(operation.status) ||
    (outcome !== null && outcome !== "delivered")
  ) {
    return "";
  }
  return operation.intent.kind === "earn.deposit" ? "−" : "+";
}
