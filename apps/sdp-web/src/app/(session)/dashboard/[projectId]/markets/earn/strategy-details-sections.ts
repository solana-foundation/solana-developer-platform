import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { strategyCompositionRows } from "./strategy-composition";
import { strategyDetailsCopy } from "./strategy-details-copy";

/**
 * Every strategy a details disclosure can describe: discovery rows carry
 * composition (only discovery populates it), the holdings rows keep it optional
 * beside the catalogue fields they join.
 */
export type StrategyForDetails = EarnStrategy & Pick<EarnCoreStrategy, "composition">;

/** The details sections, in tab order. */
export const STRATEGY_DETAILS_SECTIONS = ["composition", "liquidity", "timing"] as const;

export type StrategyDetailsSection = (typeof STRATEGY_DETAILS_SECTIONS)[number];

/**
 * The sections a strategy has something of its own for, in tab order: holdings,
 * a liquidity schedule, or timing its provider publishes. Empty when it reports
 * nothing beyond its catalogue row, so callers offer no details at all; once
 * there is something, the liquidity term joins to frame it.
 *
 * @param strategy - The strategy, with the snapshot discovery attached, if any.
 * @returns The sections to show; empty means no details.
 */
export function strategyDetailsSections(strategy: StrategyForDetails): StrategyDetailsSection[] {
  const copy = strategyDetailsCopy(strategy.provider);
  const snapshot = strategy.composition;
  const reported = {
    composition: snapshot !== undefined && strategyCompositionRows(snapshot).length > 0,
    liquidity: (snapshot?.liquiditySchedule?.length ?? 0) > 0,
    timing:
      snapshot?.withdrawalMinimumHours !== undefined ||
      copy.depositTiming !== undefined ||
      copy.withdrawalTiming !== undefined,
  } satisfies Record<StrategyDetailsSection, boolean>;
  if (!reported.composition && !reported.liquidity && !reported.timing) return [];
  return STRATEGY_DETAILS_SECTIONS.filter(
    (section) => section === "liquidity" || reported[section]
  );
}

/**
 * Whether a strategy has details worth opening; the one rule every info icon follows.
 *
 * @param strategy - The strategy, with the snapshot discovery attached, if any.
 * @returns False when the strategy reports nothing beyond its catalogue row.
 */
export function hasStrategyDetails(strategy: StrategyForDetails): boolean {
  return strategyDetailsSections(strategy).length > 0;
}
