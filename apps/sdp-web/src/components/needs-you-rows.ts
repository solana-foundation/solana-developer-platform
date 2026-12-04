/** The rows a Needs you block lists before it links to the rest. */
export const NEEDS_YOU_LIMIT = 5;

/**
 * The rows a Needs you block shows, in the order it lists them: a page that defers to Needs you
 * defers only to these, since a row past them has nothing on screen to open.
 *
 * @param rows - Every waiting row, oldest first.
 * @returns The rows the block shows.
 */
export function shownNeedsYouRows<Row>(rows: readonly Row[]): readonly Row[] {
  return rows.slice(0, NEEDS_YOU_LIMIT);
}
