import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import type { ReactNode } from "react";
import { dashboardOverviewTilesClassName } from "@/components/dashboard-workspace-panel";
import { EARN_SUMMARY_FIGURE, EARN_SUMMARY_LABEL } from "./earn/earn-summary-layout";
import { EARN_WIDE_ONLY_COLUMN } from "./earn/earn-table-layout";

/**
 * The Markets overview's layout, shared by the page and its route skeleton so the two draw the
 * same footprint by construction: which tiles a project gets and how many rows the hero holds.
 * No "use client" directive and no data imports: the shell's loading boundary renders these, so
 * whatever this module imports ships on every dashboard page.
 */

/** An action tile on the overview. */
export type MarketsTile = "deposit" | "newTrade" | "offerYield" | "withdraw" | "trades";

/**
 * The tiles the overview offers, in the design's order (two to a row: Deposit beside New trade,
 * Offer yield beside Withdraw). Writes are offered only to members who can write, and a trade only
 * where DvP runs. With nothing in Earn there is nothing to deposit from or withdraw, so those two
 * go. A project without Earn gets DvP's own tiles: its trades, and a new one.
 *
 * @param input - Which modules run, whether the member can write, and whether Earn holds nothing.
 * @returns The tiles to draw.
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

const HELD_ROW_SLOT_IDS = ["one", "two", "three"] as const;

/**
 * The held strategies the hero lists by name, as Home lists its top holdings; past this many its
 * last row sums the rest. The hero's height holds this many rows (`MarketsHeroFrame`).
 */
export const MARKETS_HELD_STRATEGY_LIMIT = HELD_ROW_SLOT_IDS.length;

/** One held strategy's 52px row. */
export const MARKETS_HELD_ROW = "flex h-13 min-w-0 items-center gap-4";

/**
 * Recent movements' columns, in the frame every Earn table shares (`earn-table-layout.ts`). On a
 * phone the status drops out and reads under the strategy's name instead.
 */
export const MARKETS_MOVEMENT_COLUMNS = {
  time: "w-[34%] @2xl:w-[24%]",
  status: `${EARN_WIDE_ONLY_COLUMN} @2xl:w-[18%]`,
  strategy: "w-[38%] @2xl:w-[34%]",
  amount: "w-[28%] text-right @2xl:w-[24%]",
} as const;

/**
 * The hero's footprint, which every state draws in: the 16px label line, the 44px figure 6px
 * under it, room for three 52px strategy rows 8px apart (the most the hero lists, its last row
 * summing the rest), then the rule and the 24px facts line. Every part keeps its height whatever
 * it holds, so loading, ready, zero and failure share one height and nothing under the hero moves
 * when the reads land. The facts line is the exception: figures wider than the column wrap it to
 * a second row, 28px taller, as a six-figure balance does in the 319px column at 1024 wide.
 *
 * @param props - The frame's parts.
 * @param props.label - The label line's content.
 * @param props.figure - The figure.
 * @param props.facts - The facts line's content.
 * @param props.children - The strategy rows, as `li` elements.
 * @returns The hero frame.
 */
export function MarketsHeroFrame({
  children,
  facts,
  figure,
  label,
}: {
  children?: ReactNode;
  facts: ReactNode;
  figure: ReactNode;
  label: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className={EARN_SUMMARY_LABEL}>{label}</div>
      <div className={`${EARN_SUMMARY_FIGURE} whitespace-nowrap`}>{figure}</div>
      {/* MARKETS_HELD_STRATEGY_LIMIT (three) 52px rows and the 8px gaps between them. */}
      <ul className="mt-6 flex min-h-[10.75rem] min-w-0 flex-col gap-2">{children}</ul>
      <div className="mt-6 border-t border-border-default pt-6">
        <div className="flex min-h-6 items-center">{facts}</div>
      </div>
    </div>
  );
}

/**
 * Holds the hero's footprint for a state drawn in its place (zero, failure): the empty frame sits
 * invisibly under the content, so the two take the taller height of the pair.
 *
 * @param props - The hold's props.
 * @param props.children - What the hero shows instead.
 * @returns The content in the hero's footprint.
 */
export function MarketsHeroHold({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-w-0">
      <div aria-hidden="true" className="invisible col-start-1 row-start-1">
        <MarketsHeroFrame facts={null} figure={null} label={null} />
      </div>
      <div className="col-start-1 row-start-1 min-w-0">{children}</div>
    </div>
  );
}

/** The hero while its reads load: the label, the figure, three strategy rows and the facts. */
export function MarketsHeroSkeleton() {
  return (
    <div data-markets-loading="hero">
      <MarketsHeroFrame
        facts={<SkeletonBlock className="h-4 w-56 max-w-full" />}
        figure={<SkeletonBlock className="h-11 w-40" />}
        label={<SkeletonBlock className="h-3 w-20" />}
      >
        {HELD_ROW_SLOT_IDS.map((id) => (
          <li className={MARKETS_HELD_ROW} key={id}>
            <SkeletonBlock className="size-9 shrink-0 rounded-full" />
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <SkeletonBlock className="h-3.5 w-36 max-w-full" />
              <SkeletonBlock className="h-3 w-24 max-w-full" />
            </span>
            <SkeletonBlock className="h-3.5 w-16 shrink-0" />
          </li>
        ))}
      </MarketsHeroFrame>
    </div>
  );
}

const TILE_SKELETON_IDS = ["one", "two", "three", "four"] as const;

/**
 * A tile placeholder per tile the page will draw, each the ActionTile's 120px height.
 *
 * @param props - The placeholders' props.
 * @param props.count - How many tiles to hold.
 * @returns The tile grid's placeholders.
 */
export function MarketsTilesSkeleton({ count }: { count: number }) {
  return (
    <div className={dashboardOverviewTilesClassName} data-markets-loading="tiles">
      {TILE_SKELETON_IDS.slice(0, count).map((id) => (
        <SkeletonBlock className="h-30 w-full rounded-control" key={id} />
      ))}
    </div>
  );
}
