/**
 * A By strategy row, 64px tall before its data lands too. Its hover wash bleeds 8px past the
 * rules on both sides, so the row's text stays on the section's edge.
 */
export const CUSTOMER_STRATEGY_ROW =
  "-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-sm px-2 py-3";

/**
 * The By wallet toolbar: the search at the design's 30px beside Filter, as the Strategies list
 * draws its own (`HOLDINGS_STRATEGIES_TOOLBAR`). The design sets it 28px under the block's head
 * (its 24px head gap and its own 4px), 12px more than the block's 16px gap.
 */
export const CUSTOMER_WALLET_TOOLBAR = "mt-3 [--input-height-lg:1.875rem]";

/** The By wallet search: the row beside Filter below 42rem of content, 224px from there. */
export const CUSTOMER_WALLET_SEARCH = "min-w-0 flex-1 @2xl:w-56 @2xl:flex-none";

/** A By wallet row below 56rem, shared with its loading state: two lines, a rule between rows. */
export const CUSTOMER_WALLET_ROW =
  "flex flex-col gap-1 border-b border-border-subtle py-3 first:pt-0 last:border-b-0";

/**
 * The By wallet table as the design sets it: flush with the section, so its rules end on the
 * text's edge, and 20px between columns. Its rows open nothing, so they take no hover wash, as the
 * design washes only a row that opens something. Earn's other tables still bleed 12px
 * (`EARN_TABLE_FRAME`).
 */
export const CUSTOMER_TABLE_FRAME =
  "min-w-0 [--table-cell-padding-x-edge:0rem] [--table-cell-padding-x:0.625rem] [--table-row-bg-hover:transparent]";

/** The By wallet table's columns from 56rem, where it replaces the phone's two-line rows. */
export const CUSTOMER_WALLET_COLUMNS = {
  wallet: "w-[26%]",
  strategies: "w-[38%]",
  positions: "w-[14%] text-right",
  value: "w-[22%] text-right",
} as const;

/** The period totals' controls: the presets, then From and To at a toolbar's 30px and 14px. */
export const CUSTOMER_TOTALS_CONTROLS =
  "flex flex-wrap items-center gap-x-6 gap-y-4 [--input-height-xl:1.875rem] [--input-text-size-xl:var(--font-size-body)]";

/** From and To: beside each other, each label over its field on a phone and before it from there. */
export const CUSTOMER_TOTALS_DATES = "grid w-full grid-cols-2 gap-x-6 sm:flex sm:w-auto";

export const CUSTOMER_TOTALS_DAY =
  "flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2";

/** Settled amounts beside network fees from 56rem of content, one list over the other below. */
export const CUSTOMER_TOTALS_COLUMNS = "grid min-w-0 gap-x-12 gap-y-6 @4xl:grid-cols-2";

/** The coverage line, in the height its longest text needs, so new dates never move the page. */
export const CUSTOMER_TOTALS_NOTE = "min-h-20 text-meta text-secondary @4xl:min-h-10";
