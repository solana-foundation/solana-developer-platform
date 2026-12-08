import {
  type EarnStrategy as BaseEarnStrategy,
  EARN_STRATEGY_SOURCE_KINDS,
  type EarnStrategySourceKind,
} from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  knownWireDecimal,
  sortByOptionalDecimal,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-decimal";
import {
  type EarnDepositAvailabilityLabels,
  earnProviderLabel,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import {
  earnStrategyRateValue,
  earnStrategyReferenceKey,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import { type HoldingsStrategyPosition, strategyPositionValue } from "./holdings-allocation";

/**
 * The Strategies tab's list of available strategies, as pure data: each row worked out once per
 * read, then narrowed by the toolbar's filters and search and put in the order its sort names.
 * No "use client" directive: nothing here renders.
 */

/** A strategy as the Strategies tab lists it: a discovery row with its capabilities and rate. */
export type HoldingsStrategy = BaseEarnStrategy &
  Pick<EarnCoreStrategy, "capabilities"> &
  Partial<Pick<EarnCoreStrategy, "rate" | "composition">>;

/**
 * Why a row offers no Deposit, in the words its cell reads (`earnDepositAvailabilityLabel`): one
 * reason per verdict, never a bare "Unavailable".
 */
export const HOLDINGS_AVAILABILITY_LABELS = {
  available: "DashboardMarkets.treasury.depositAvailable",
  cluster_unavailable: "DashboardMarkets.treasury.clusterUnavailable",
  strategy_unavailable: "DashboardMarkets.treasury.depositsClosed",
  environment_unavailable: "DashboardMarkets.treasury.productionUnavailable",
  region_unavailable: "DashboardMarkets.treasury.regionUnavailable",
  access_unavailable: "DashboardMarkets.treasury.accessUnavailable",
  provider_not_configured: "DashboardMarkets.treasury.providerNotConfigured",
  provider_disabled: "DashboardMarkets.treasury.depositsClosed",
  production_only: "DashboardMarkets.treasury.sandboxUnavailable",
} as const satisfies EarnDepositAvailabilityLabels;

/** Rows a page of the list shows. */
export const HOLDINGS_STRATEGIES_PAGE_SIZE = 25;

/** The sort select's orders, the first its default: held first, then by name. */
export const HOLDINGS_STRATEGY_SORTS = ["held", "name", "apy", "tvl"] as const;
export type HoldingsStrategySort = (typeof HOLDINGS_STRATEGY_SORTS)[number];

/** The Holding filter's choices. */
export const HOLDINGS_HOLDING_FILTERS = ["held", "not_held"] as const;
export type HoldingsHoldingFilter = (typeof HOLDINGS_HOLDING_FILTERS)[number];

/** What narrows the list: the filter menu's choices and the search text. */
export interface HoldingsStrategyQuery {
  holding?: HoldingsHoldingFilter;
  assetClass?: EarnStrategySourceKind;
  provider?: string;
  search: string;
}

/** One row with every figure the filters, search and sort read. */
export interface HoldingsStrategyRow {
  strategy: HoldingsStrategy;
  /** Another cluster's shelf (Sandbox's mainnet preview), listed below the project's own. */
  preview: boolean;
  /** What the project holds in it (`strategyPositionValue`); undefined while positions are unread. */
  position: ReturnType<typeof strategyPositionValue> | undefined;
  /** Whether the project holds it; undefined while that cannot be told. */
  held: boolean | undefined;
  providerLabel: string;
  /** Name and provider, lowercased once for the search. */
  searchText: string;
  /** The APY and TVL as comparable decimals, undefined when unknown, so they sort last. */
  apy: string | undefined;
  tvl: string | undefined;
}

/** What the filter menu offers for the rows it narrows. */
export interface HoldingsStrategyFilterOptions {
  /** Offered only while every row knows whether it is held. */
  holding: boolean;
  assetClasses: readonly EarnStrategySourceKind[];
  providers: readonly { value: string; label: string }[];
}

/**
 * The provider's reported TVL in dollars as a decimal, when it is a usable figure. A number too
 * large or small for plain notation reads as unknown rather than as a malformed decimal.
 */
export function strategyTvlUsd(
  strategy: Pick<BaseEarnStrategy, "riskMetadata">
): string | undefined {
  const tvl = strategy.riskMetadata?.tvlUsd;
  return typeof tvl === "number" ? knownWireDecimal(String(tvl)) : undefined;
}

/**
 * Held when a position is recorded, or when a wallet holds its shares with none behind them.
 * Without the witness of unrecorded shares, a strategy with no recorded position is unknown.
 */
function strategyHeld(
  position: ReturnType<typeof strategyPositionValue>,
  witnessed: boolean
): boolean | undefined {
  if (position.count > 0) return true;
  if (!position.unrecorded) return false;
  return witnessed ? true : undefined;
}

/**
 * Works out each strategy's row once, for every filter, search and sort to read.
 *
 * @param strategies - The shelf the tab lists.
 * @param context - The project's cluster, its positions (undefined while unread) and the
 *   allocation's witness of unrecorded shares.
 * @returns One row per strategy, in the shelf's order.
 */
export function holdingsStrategyRows(
  strategies: readonly HoldingsStrategy[],
  {
    cluster,
    positions,
    unrecordedShareMints,
  }: {
    cluster: SolanaCluster;
    positions: readonly HoldingsStrategyPosition[] | undefined;
    unrecordedShareMints: ReadonlySet<string> | undefined;
  }
): HoldingsStrategyRow[] {
  // Grouped once, so each row reads its own positions instead of scanning them all.
  const positionsByStrategy = new Map<string, HoldingsStrategyPosition[]>();
  for (const position of positions ?? []) {
    const key = earnStrategyReferenceKey(position.provider, position.providerReference);
    const group = positionsByStrategy.get(key);
    if (group) group.push(position);
    else positionsByStrategy.set(key, [position]);
  }
  return strategies.map((strategy) => {
    const providerLabel = earnProviderLabel(strategy.provider);
    const position =
      positions === undefined
        ? undefined
        : strategyPositionValue(
            strategy,
            positionsByStrategy.get(
              earnStrategyReferenceKey(strategy.provider, strategy.providerReference)
            ),
            unrecordedShareMints
          );
    return {
      strategy,
      preview: strategy.hostCluster !== cluster,
      position,
      held: position && strategyHeld(position, unrecordedShareMints !== undefined),
      providerLabel,
      searchText: `${strategy.name} ${providerLabel}`.toLowerCase(),
      apy: knownWireDecimal(earnStrategyRateValue(strategy)),
      tvl: strategyTvlUsd(strategy),
    };
  });
}

/**
 * The filter menu's choices for these rows: only asset classes and providers some row has, and
 * Holding only while every row can answer it.
 *
 * @param rows - The decorated rows.
 * @param collator - Orders the providers by label, in the viewer's locale.
 * @returns What each filter offers.
 */
export function holdingsStrategyFilterOptions(
  rows: readonly HoldingsStrategyRow[],
  collator: Intl.Collator
): HoldingsStrategyFilterOptions {
  const providers = new Map<string, string>();
  const assetClasses = new Set<EarnStrategySourceKind>();
  for (const { providerLabel, strategy } of rows) {
    providers.set(strategy.provider, providerLabel);
    assetClasses.add(strategy.sourceKind);
  }
  return {
    holding: rows.length > 0 && rows.every(({ held }) => held !== undefined),
    assetClasses: EARN_STRATEGY_SOURCE_KINDS.filter((kind) => assetClasses.has(kind)),
    providers: [...providers]
      .map(([value, label]) => ({ value, label }))
      .sort((left, right) => collator.compare(left.label, right.label)),
  };
}

/**
 * The query as it can apply: a filter whose choice the menu no longer offers (a provider that
 * left the shelf, Holding while positions reread) drops, so no filter applies that the menu
 * does not show.
 *
 * @param query - The toolbar's query.
 * @param options - What the menu offers now.
 * @returns The query the list applies.
 */
export function offeredHoldingsStrategyQuery(
  query: HoldingsStrategyQuery,
  options: HoldingsStrategyFilterOptions
): HoldingsStrategyQuery {
  const { assetClass, holding, provider } = query;
  return {
    search: query.search,
    holding: options.holding ? holding : undefined,
    assetClass:
      assetClass !== undefined && options.assetClasses.includes(assetClass)
        ? assetClass
        : undefined,
    provider: options.providers.some(({ value }) => value === provider) ? provider : undefined,
  };
}

/**
 * The rows the query keeps, in the sort's order. The project's own shelf always lists first,
 * so Sandbox's mainnet preview stays below its devnet strategies whatever the sort. Ties fall
 * back to the name; APY and TVL read highest first, unknown last.
 *
 * @param rows - The decorated rows.
 * @param query - The query as it applies (`offeredHoldingsStrategyQuery`).
 * @param sort - The sort select's order.
 * @param collator - Compares names in the viewer's locale.
 * @returns The rows to page through.
 */
export function listHoldingsStrategies(
  rows: readonly HoldingsStrategyRow[],
  query: HoldingsStrategyQuery,
  sort: HoldingsStrategySort,
  collator: Intl.Collator
): HoldingsStrategyRow[] {
  const needle = query.search.trim().toLowerCase();
  const kept = rows.filter(
    (row) =>
      (query.holding === undefined || row.held === (query.holding === "held")) &&
      (query.assetClass === undefined || row.strategy.sourceKind === query.assetClass) &&
      (query.provider === undefined || row.strategy.provider === query.provider) &&
      row.searchText.includes(needle)
  );
  const byName = kept.sort((left, right) =>
    collator.compare(left.strategy.name, right.strategy.name)
  );
  let ordered: HoldingsStrategyRow[];
  switch (sort) {
    case "held":
      ordered = byName.sort(
        (left, right) => Number(right.held === true) - Number(left.held === true)
      );
      break;
    case "name":
      ordered = byName;
      break;
    case "apy":
      ordered = sortByOptionalDecimal(byName, ({ apy }) => apy, "descending");
      break;
    case "tvl":
      ordered = sortByOptionalDecimal(byName, ({ tvl }) => tvl, "descending");
      break;
    default: {
      const unhandled: never = sort;
      throw new Error(`Unhandled strategy sort: ${String(unhandled)}`);
    }
  }
  return ordered.sort((left, right) => Number(left.preview) - Number(right.preview));
}
