/**
 * A row that opens a record: the row takes `row`, and the link in its first cell takes `link`,
 * which stretches over the whole row, so a pointer opens it anywhere and a keyboard reaches it
 * once.
 */
export const DASHBOARD_TABLE_ROW_LINK = {
  row: "relative hover:bg-fill-subtle",
  link: "after:absolute after:inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong",
} as const;
