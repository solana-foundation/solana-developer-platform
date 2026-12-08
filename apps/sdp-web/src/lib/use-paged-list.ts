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

/**
 * Pages a list held in memory: the current page, how many there are, and the rows to show. The
 * page is clamped to the list, so a list that shrinks under it (a search, a refresh) never leaves
 * it on a page past the end.
 *
 * @param items - The whole list, already filtered.
 * @param pageSize - Rows per page.
 * @param landing - A row to turn to, once per key, as soon as the list holds it.
 * @returns The page state and the visible rows; `reset` goes back to the first page.
 */
export function usePagedList<T>(
  items: readonly T[],
  pageSize: number,
  { key, index }: PagedListLanding = NO_LANDING
) {
  const [requestedPage, setPage] = useState(1);
  const [landedFor, setLandedFor] = useState<string | null>(null);
  if (key !== landedFor && (key === null || index >= 0)) {
    setLandedFor(key);
    if (key !== null) setPage(Math.floor(index / pageSize) + 1);
  }
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(requestedPage, pageCount);
  const visible = items.slice((page - 1) * pageSize, page * pageSize);
  return { page, pageCount, visible, setPage, reset: () => setPage(1) };
}
