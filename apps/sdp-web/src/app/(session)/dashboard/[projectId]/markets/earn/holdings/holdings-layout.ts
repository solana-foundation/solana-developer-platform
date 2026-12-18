import { EARN_WIDE_ONLY_COLUMN as WIDE_ONLY } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-table-layout";

/**
 * The columns of the Strategies tab's tables, shared by the tab and its route skeleton so the
 * two draw the same widths by construction, in the frame every Earn table shares
 * (`earn-table-layout.ts`, which says how the widths work). No "use client" directive, for the
 * same reason. A status that drops out on a phone reads under the row's balance instead.
 */

/** Active positions and No longer offered, in the design's order. */
export const HOLDINGS_POSITION_COLUMNS = {
  position: "w-[46%] @2xl:w-[28%]",
  balance: "w-[26%] text-right @2xl:w-[16%]",
  wallet: `${WIDE_ONLY} @2xl:w-[16%]`,
  status: `${WIDE_ONLY} @2xl:w-[22%]`,
  actions: "w-[28%] text-right @2xl:w-[18%]",
} as const;

export const HOLDINGS_STRATEGY_COLUMNS = {
  strategy: "w-[52%] @2xl:w-[30%]",
  position: `${WIDE_ONLY} text-right @2xl:w-[14%]`,
  apy: "w-[18%] text-right @2xl:w-[11%]",
  tvl: `${WIDE_ONLY} text-right @2xl:w-[11%]`,
  liquidity: `${WIDE_ONLY} @2xl:w-[14%]`,
  actions: "w-[30%] text-right @2xl:w-[20%]",
} as const;

/**
 * Activity's table: Movement, Amount, Status (its word and why), Wallet and Created, in the
 * design's order. Status's reason wraps to two lines on the row, never a tooltip, so it needs no
 * more room than the timestamp, which wraps only where its column is too narrow for one line:
 * content wider than its cell would widen the table's scroll area. A phone keeps Movement and
 * Amount, and the status word reads under the amount.
 */
export const HOLDINGS_MOVEMENT_COLUMNS = {
  movement: "w-[58%] @2xl:w-[26%]",
  amount: "w-[42%] text-right @2xl:w-[16%]",
  status: `${WIDE_ONLY} @2xl:w-[20%]`,
  wallet: `${WIDE_ONLY} @2xl:w-[16%]`,
  created: `${WIDE_ONLY} text-right @2xl:w-[22%]`,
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

/** Activity's toolbar: Filter, then search on the same row, every control 30px tall. */
export const HOLDINGS_MOVEMENTS_TOOLBAR = "[--input-height-lg:1.875rem]";

/** Activity's search field: what is left of the row on a phone, 14rem from `sm`. */
export const HOLDINGS_MOVEMENTS_SEARCH = "min-w-0 flex-1 sm:w-56 sm:flex-none";

/**
 * The Activity body keeps four rows' height in every state: the 30px toolbar, 16px, then a 30px
 * head over four 65px rows. Nothing yet, nothing matching or a failed read sits in the middle.
 */
export const HOLDINGS_MOVEMENTS_BODY = "flex min-h-[21rem] min-w-0 flex-col gap-4";
