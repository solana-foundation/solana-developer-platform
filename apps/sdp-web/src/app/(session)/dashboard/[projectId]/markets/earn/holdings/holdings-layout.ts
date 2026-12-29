import { EARN_WIDE_ONLY_COLUMN as WIDE_ONLY } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-table-layout";

/**
 * The columns of the Strategies tab's tables, shared by the tab and its route skeleton so the
 * two draw the same widths by construction, in the frame every Earn table shares
 * (`earn-table-layout.ts`, which says how the widths work). No "use client" directive, for the
 * same reason. A status that drops out on a phone reads under the row's balance instead. An
 * amount fills its cell from the right and a status from the left, so the padding on its other
 * side goes to the text: the longest status ("Withdrawal pending") keeps one line, and the next
 * column's padding still sets the two apart.
 */

/** Active positions and No longer offered, in the design's order. */
export const HOLDINGS_POSITION_COLUMNS = {
  position: "w-[44%] @2xl:w-[27%]",
  balance: "w-[26%] ps-0 text-right @2xl:w-[16%]",
  wallet: `${WIDE_ONLY} @2xl:w-[20%]`,
  status: `${WIDE_ONLY} pe-0 @2xl:w-[19%]`,
  actions: "w-[30%] text-right @2xl:w-[18%]",
} as const;

export const HOLDINGS_STRATEGY_COLUMNS = {
  strategy: "w-[49%] @2xl:w-[30%]",
  position: `${WIDE_ONLY} ps-0 text-right @2xl:w-[14%]`,
  apy: "w-[22%] text-right @2xl:w-[11%]",
  tvl: `${WIDE_ONLY} text-right @2xl:w-[11%]`,
  liquidity: `${WIDE_ONLY} @2xl:w-[14%]`,
  actions: "w-[29%] text-right @2xl:w-[20%]",
} as const;

/**
 * At 896px the strategy gets its own column, wide enough for "Steakhouse USDC" and its arrow.
 * Below that it stays with the movement, whose two lines leave room for the date on two, and on
 * phones the status also moves under the amount.
 */
export const HOLDINGS_MOVEMENT_COLUMNS = {
  movement: "w-[56%] @2xl:w-[28%] @4xl:w-[15.5%]",
  amount: "w-[44%] ps-0 text-right @2xl:w-[15%] @4xl:w-[14%]",
  status: `${WIDE_ONLY} pe-0 @2xl:w-[20%] @4xl:w-[15.5%]`,
  strategy: "hidden @4xl:table-cell @4xl:w-[18%]",
  wallet: `${WIDE_ONLY} @2xl:w-[20%] @4xl:w-[17%]`,
  created: `${WIDE_ONLY} text-right @2xl:w-[17%] @4xl:w-[20%]`,
} as const;

/** Any holdings table's columns, as the route skeleton draws them. */
export type HoldingsTableColumns =
  | typeof HOLDINGS_POSITION_COLUMNS
  | typeof HOLDINGS_STRATEGY_COLUMNS
  | typeof HOLDINGS_MOVEMENT_COLUMNS;

/**
 * The strategies list's toolbar: Filter and sort, then search. Below `lg` the search takes its
 * own full-width row, as Issuance's list sets it, and every control is 30px tall.
 */
export const HOLDINGS_STRATEGIES_TOOLBAR =
  "[--input-height-lg:1.875rem] max-lg:flex-wrap max-lg:[&>:last-child]:contents";

/** The toolbar's search field: what is left of its row from `lg`, a row of its own below. */
export const HOLDINGS_STRATEGIES_SEARCH = "min-w-0 flex-1 max-lg:basis-full lg:w-56 lg:flex-none";

/**
 * The strategies body keeps the ready list's height in every state: the toolbar (two 30px rows
 * 12px apart below `lg`, one from it), 16px, then a 30px head over four 65px rows. A failed or
 * empty shelf, which drops the toolbar, sits in the middle of that footprint.
 */
export const HOLDINGS_STRATEGIES_BODY =
  "flex min-h-[23.625rem] min-w-0 flex-col gap-4 lg:min-h-[21rem]";

/**
 * The positions body keeps the two-row table's height in every state (a 30px head over two
 * 65px rows), so the loading rows, an empty list and a short one share a footprint and the
 * sections under them never move.
 */
export const HOLDINGS_POSITIONS_BODY = "flex min-h-40 min-w-0 flex-col";

/**
 * The Activity body keeps four rows' height in every state: the 36px toolbar, 16px, then a 30px
 * head over four 65px rows. Nothing yet, nothing matching or a failed read sits in the middle.
 */
export const HOLDINGS_MOVEMENTS_BODY = "flex min-h-[21.375rem] min-w-0 flex-col gap-4";
