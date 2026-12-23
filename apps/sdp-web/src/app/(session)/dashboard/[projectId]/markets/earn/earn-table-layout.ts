import type { CUSTOMER_WALLET_COLUMNS } from "./embedded-yield-layout";
import type { HoldingsTableColumns } from "./holdings/holdings-layout";

/**
 * What Earn's tables share, the holdings tables and Embedded Yield's alike: the
 * frame each page and its route skeleton set them in. No "use client" directive: the
 * server-rendered loading boundaries read these as values, and a client module would hand them
 * reference proxies instead.
 *
 * Each table lays out by its own columns, by id, as fixed-layout widths that sum to 100% at each
 * width. Columns that do not fit a phone drop out below `@2xl` (a 672px work area), so a row's
 * action is always on screen without scrolling the table sideways.
 */

/** Any Earn table's columns: the holdings tables and Embedded Yield's. */
export type EarnTableColumns = HoldingsTableColumns | typeof CUSTOMER_WALLET_COLUMNS;

/** Hidden until the work area is 672px wide (`@2xl`). */
export const EARN_WIDE_ONLY_COLUMN = "hidden @2xl:table-cell";

/**
 * A table set on the page with a 12px bleed, so cell text lines up with the title. The current
 * design sets its tables flush instead, as Customers does (`CUSTOMER_TABLE_FRAME`).
 */
export const EARN_TABLE_FRAME = "min-w-0 -mx-3";

/**
 * The borderless design-system table, laid out by its columns' fixed widths. A phone sets them
 * 16px apart, half the usual gap, so an amount in dollars, which has no space to wrap at, stays
 * whole beside its row's action.
 */
export const EARN_TABLE =
  "rounded-none border-0 @max-2xl:[--table-cell-padding-x:0.5rem] [&_table]:table-fixed";
