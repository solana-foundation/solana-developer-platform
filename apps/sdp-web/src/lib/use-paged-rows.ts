"use client";

import { useState } from "react";

/** One page of a list held whole in memory, and where it sits in the list. */
export interface RowsPage<Row> {
  rows: readonly Row[];
  /** The page shown, from 1. */
  page: number;
  pageCount: number;
  /** The first row's position in the list, from 1 (0 for an empty list). */
  start: number;
  /** The last row's position in the list, from 1 (0 for an empty list). */
  end: number;
}

/**
 * One page of `rows`. A page past the last (the list shrank on a refresh) clamps to the last,
 * so a table never draws empty while there is something to show.
 *
 * @param rows - The whole list, in display order.
 * @param page - The page asked for, from 1.
 * @param pageSize - Rows on a page.
 * @returns The page's rows and its place in the list.
 */
export function pageOfRows<Row>(
  rows: readonly Row[],
  page: number,
  pageSize: number
): RowsPage<Row> {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(Math.max(1, Math.trunc(page) || 1), pageCount);
  const offset = (current - 1) * pageSize;
  const shown = rows.slice(offset, offset + pageSize);
  return {
    rows: shown,
    page: current,
    pageCount,
    start: shown.length === 0 ? 0 : offset + 1,
    end: offset + shown.length,
  };
}

/**
 * Pages a list the page already holds whole, for `ArrowPagination`. The page lives in component
 * state, so it resets when the list's owner remounts.
 *
 * @param rows - The whole list, in display order.
 * @param pageSize - Rows on a page.
 * @returns The current page, and `goToPage` for the pager.
 */
export function usePagedRows<Row>(
  rows: readonly Row[],
  pageSize: number
): RowsPage<Row> & { goToPage: (page: number) => void } {
  const [page, setPage] = useState(1);
  return { ...pageOfRows(rows, page, pageSize), goToPage: setPage };
}
