import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { isWellKnownUsdStableMint } from "@sdp/types/well-known-tokens";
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
  strategyPositionValue,
} from "./earn/holdings/holdings-allocation";
import type { HoldingsReadStage } from "./earn/holdings/use-holdings-summary";
import { MARKETS_HELD_STRATEGY_LIMIT } from "./markets-overview-layout";

/** The movements Recent activity lists. */
const RECENT_MOVEMENT_LIMIT = 5;

/**
 * Where the overview's hero stands:
 * - `loading` until the positions, funding wallets, shelf and feed have each read once;
 * - `failed` when the positions or wallets could not be read even once, so there is no figure;
 * - `zero` with nothing in strategies, no stablecoin to put there and nothing on the move
 *   ("No USD stablecoin balance");
 * - `ready` otherwise, including a funded project with nothing deposited ($0.00 in strategies).
 */
export type MarketsHeroState = "loading" | "failed" | "zero" | "ready";

/**
 * The hero's state, from the same summary Strategies reads and the shared movements feed.
 */
export function resolveMarketsHeroState(input: {
  readStage: HoldingsReadStage;
  allocation: Pick<
    HoldingsAllocation,
    "availableCash" | "deployedValue" | "offShelfPositionIds" | "unrecordedShareMints"
  >;
  operations: readonly Operation[] | undefined;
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
  const { availableCash, deployedValue, offShelfPositionIds, unrecordedShareMints } =
    input.allocation;
  // Zero needs both figures known and empty: an unknown one may hide money, so it reads ready.
  // A holding off the shelf, or in shares no position records, is in neither figure but is still
  // money at work.
  const empty = (value: string | undefined) => value !== undefined && !isPositiveDecimal(value);
  if (
    !empty(deployedValue) ||
    !empty(availableCash) ||
    (offShelfPositionIds?.size ?? 0) > 0 ||
    (unrecordedShareMints?.size ?? 0) > 0
  ) {
    return "ready";
  }
  // Money on the move is in neither figure: a deposit that has left the wallet but not reached
  // its position, or a withdrawal queued for payment. A feed that could not be read may hide one.
  const { operations } = input;
  return operations === undefined || operations.some(isEarnMovementInFlight) ? "ready" : "zero";
}

/** One strategy the project holds in one deposit token, summed across the wallets that hold it. */
export interface MarketsHeldStrategy {
  key: string;
  /** The shelf strategy it holds, whose record the row opens; undefined off the shelf. */
  strategyId: string | undefined;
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
 * rows in their original order. A value follows Strategies' rule (`strategyPositionValue`) for the
 * row's one token, where Strategies adds a strategy's USD stablecoins up in one row. The shelf
 * supplies the strategy name and rate, with the position label as fallback.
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
        "currentApy" | "id" | "name" | "provider" | "providerReference" | "rate" | "shareMint"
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
    const total = strategyPositionValue(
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
        strategyId: strategy?.id,
        name: strategy?.name ?? positionDisplayName(first),
        provider: first.provider,
        rate: strategy ? earnStrategyRateValue(strategy) : undefined,
        tokenMint: first.tokenMint,
        value: total.kind === "known" ? total.value : undefined,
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
