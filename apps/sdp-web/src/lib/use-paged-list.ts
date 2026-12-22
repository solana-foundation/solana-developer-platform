"use client";

import { useState } from "react";

/** A row a paged list turns to once it is listed, such as the one a link names. */
export interface PagedListLanding {
  /** What the turn is for, null for none. It turns once per key, so paging away is the reader's. */
  key: string | null;
  /** The row's index in the list, -1 until it is listed. */
  index: number;
}

const NO_LANDING: PagedListLanding = { key: null, index: -1 };

/** Where a paged list turns on its own, beside the reader's paging. */
export interface PagedListTurns {
  /** Page to restore on mount, clamped to the loaded items. */
  initialPage?: number;
  /** Forget an out-of-range requested page once the initial results are available. */
  clampRequest?: boolean;
  /** Back to the first page whenever this changes, such as a refresh count. */
  restart?: number;
  /** A row to turn to, once per key, as soon as the list holds it. */
  landing?: PagedListLanding;
}

/**
 * Pages a list held in memory: the current page, how many there are, and the rows to show. The
 * page is clamped to the list, so a list that shrinks under it (a search, a refresh) never leaves
 * it on a page past the end.
 *
 * @param items - The whole list, already filtered.
 * @param pageSize - Rows per page.
 * @param turns - When to go back to the first page, and a row to turn to.
 * @returns The page state and the visible rows; `reset` goes back to the first page.
 */
export function usePagedList<T>(
  items: readonly T[],
  pageSize: number,
  {
    initialPage = 1,
    clampRequest = false,
    restart,
    landing: { key, index } = NO_LANDING,
  }: PagedListTurns = {}
) {
  const [requestedPage, setPage] = useState(initialPage);
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(requestedPage, pageCount);
  if (clampRequest && requestedPage !== page) setPage(page);
  // Seeded with the current value, so a list mounted after a restart stays where it opens.
  const [restartedFor, setRestartedFor] = useState(restart);
  if (restart !== restartedFor) {
    setRestartedFor(restart);
    setPage(1);
  }
  // After the restart, so a row that lands in the same pass still wins.
  const [landedFor, setLandedFor] = useState<string | null>(null);
  if (key !== landedFor && (key === null || index >= 0)) {
    setLandedFor(key);
    if (key !== null) setPage(Math.floor(index / pageSize) + 1);
  }
  const visible = items.slice((page - 1) * pageSize, page * pageSize);
  return { page, pageCount, visible, setPage, reset: () => setPage(1) };
}
