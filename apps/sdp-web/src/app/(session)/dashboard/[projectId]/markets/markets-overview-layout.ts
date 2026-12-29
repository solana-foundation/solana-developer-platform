import { EARN_WIDE_ONLY_COLUMN } from "./earn/earn-table-layout";

/**
 * The Markets overview's layout rules, shared by the page and its route skeleton so the two draw
 * the same layout rules. The finished tile count depends on access and holdings.
 * `markets-overview-frame.tsx` draws them. No "use client" directive and no data imports: the
 * shell's loading boundary renders these, so whatever this module imports ships on every
 * dashboard page.
 */

/** An action tile on the overview. */
export type MarketsTile = "deposit" | "newTrade" | "offerYield" | "withdraw" | "trades";

/**
 * The tiles the overview offers, in the design's order (two to a row: Deposit beside New trade,
 * Offer yield beside Withdraw). Write tiles are for writers, and trade actions follow DvP access.
 * A project without Earn gets DvP's tiles only where it runs.
 */
export function marketsOverviewTiles(input: {
  earn: boolean;
  dvp: boolean;
  canWrite: boolean;
  zero: boolean;
}): MarketsTile[] {
  const { canWrite, dvp, earn, zero } = input;
  const newTrade: MarketsTile[] = dvp && canWrite ? ["newTrade"] : [];
  if (!earn) return dvp ? ["trades", ...newTrade] : [];
  if (zero) return [...newTrade, "offerYield"];
  return [
    ...(canWrite ? (["deposit"] as const) : []),
    ...newTrade,
    "offerYield",
    ...(canWrite ? (["withdraw"] as const) : []),
  ];
}

/** A key per held-strategy row the hero holds. */
export const MARKETS_HELD_ROW_SLOT_IDS = ["one", "two", "three"] as const;

/**
 * The held strategies the hero lists by name, as Home lists its top holdings; past this many its
 * last row sums the rest. The hero's height holds this many rows (`MarketsHeroFrame`).
 */
export const MARKETS_HELD_STRATEGY_LIMIT = MARKETS_HELD_ROW_SLOT_IDS.length;

/** One held strategy's 52px row. */
export const MARKETS_HELD_ROW = "flex h-13 min-w-0 items-center gap-4";

/**
 * Recent activity's columns, in the frame every Earn table shares (`earn-table-layout.ts`). On a
 * phone the status drops out and reads under the strategy's name instead. An amount fills its cell
 * from the right, so its left padding goes to the line under it, as in Activity.
 */
export const MARKETS_MOVEMENT_COLUMNS = {
  time: "w-[30%] @2xl:w-[24%]",
  status: `${EARN_WIDE_ONLY_COLUMN} @2xl:w-[18%]`,
  strategy: "w-[43%] @2xl:w-[34%]",
  amount: "w-[27%] ps-0 text-right @2xl:w-[24%]",
} as const;
