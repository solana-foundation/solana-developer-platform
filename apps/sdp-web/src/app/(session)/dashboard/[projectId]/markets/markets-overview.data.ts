import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { isUnsuccessfulOperationStatus, type Operation } from "@sdp/types/operations";
import { isPositiveDecimal, sortByOptionalDecimal, sumDecimalStrings } from "./earn/earn-decimal";
import { positionDisplayName } from "./earn/earn-format";
import {
  type EarnMovement,
  isEarnMovement,
  isEarnMovementInFlight,
} from "./earn/earn-movement-status";
import { earnStrategyRateValue, earnStrategyReferenceKey } from "./earn/earn-strategy";
import {
  type HoldingsAllocation,
  isOpenVaultPosition,
  isWellKnownUsdStableMint,
  strategyPositionValue,
} from "./earn/holdings/holdings-allocation";
import type { HoldingsReadStage } from "./earn/holdings/use-holdings-summary";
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

/**
 * The hero's state, from the same summary Strategies reads and the shared movements feed.
 */
export function resolveMarketsHeroState(input: {
  readStage: HoldingsReadStage;
  allocation: Pick<HoldingsAllocation, "availableCash" | "deployedValue" | "offShelfPositionIds">;
  movements: { operations: readonly Operation[] | undefined; failed: boolean };
}): MarketsHeroState {
  switch (input.readStage) {
    case "failed":
    case "loading":
      return input.readStage;
    case "ready":
      break;
    default: {
      const exhaustive: never = input.readStage;
      throw new Error(`Unhandled holdings read stage: ${String(exhaustive)}`);
    }
  }
  const { availableCash, deployedValue, offShelfPositionIds } = input.allocation;
  // Zero needs both figures known and empty: an unknown one may hide money, so it reads ready.
  // A holding off the shelf is in neither figure but is still money at work.
  const empty = (value: string | undefined) => value !== undefined && !isPositiveDecimal(value);
  if (!empty(deployedValue) || !empty(availableCash) || (offShelfPositionIds?.size ?? 0) > 0) {
    return "ready";
  }
  // Money on the move is in neither figure: a deposit that has left the wallet but not reached
  // its position, or a withdrawal queued for payment. So zero waits for the feed, and a feed that
  // could not be read may hide one, as an unknown figure may.
  const { failed, operations } = input.movements;
  if (operations === undefined) return failed ? "ready" : "loading";
  return operations.some(isEarnMovementInFlight) ? "ready" : "zero";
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

/** The strategies the hero names, ranked by USD value, and what the rest hold together. */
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

/** Use the same USD-at-par rule as the holdings total. */
function heldStrategyUsdValue(row: MarketsHeldStrategy): string | undefined {
  return isWellKnownUsdStableMint(row.tokenMint) ? row.value : undefined;
}

/**
 * The strategies the project holds through its open positions, one row per strategy and deposit
 * token. Pass the positions "In strategies" sums (`onShelfPositions`), so a holding the shelf no
 * longer lists stays out of both. Known USD values rank first, largest first, followed by unpriced
 * rows in their original order. Each row displays the value Strategies reports in its own deposit
 * token. The shelf supplies the strategy name and rate, with the position label as fallback.
 *
 * The hero holds `MARKETS_HELD_STRATEGY_LIMIT` rows whatever it lists, so its height never
 * changes with what loads. Past that many strategies the last row sums the rest when all have a
 * known USD value.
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
  for (const position of positions ?? []) {
    if (!isOpenVaultPosition(position)) continue;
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
  const sorted = sortByOptionalDecimal(held, heldStrategyUsdValue, "descending");
  if (sorted.length <= MARKETS_HELD_STRATEGY_LIMIT) return { rows: sorted, more: undefined };
  const rest = sorted.slice(MARKETS_HELD_STRATEGY_LIMIT - 1);
  return {
    rows: sorted.slice(0, MARKETS_HELD_STRATEGY_LIMIT - 1),
    more: {
      count: rest.length,
      value: knownSum(rest.map(heldStrategyUsdValue)),
    },
  };
}

/**
 * The newest movements in the shared feed, newest first. A preparation nobody submitted moved
 * nothing, so it is left out (`isEarnMovement`).
 */
export function recentEarnMovements(
  operations: readonly Operation[] | undefined
): EarnMovement[] | undefined {
  if (operations === undefined) return undefined;
  const recent: EarnMovement[] = [];
  for (const operation of operations) {
    if (isEarnMovement(operation)) recent.push(operation);
    if (recent.length === RECENT_MOVEMENT_LIMIT) break;
  }
  return recent;
}

/**
 * The token amount a movement row shows: what was delivered once SDP proved it, else the token
 * amount asked. Only a delivery counts, since a recovery's settled amount is the shares it
 * returned. A withdrawal asked in shares or as everything has none until it delivers, so its row
 * reads as asked (`formatIntentAmount`).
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
