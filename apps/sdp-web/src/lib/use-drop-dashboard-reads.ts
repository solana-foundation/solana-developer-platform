"use client";

import { useCallback } from "react";
import { type Arguments, useSWRConfig } from "swr";
import { noteDroppedReads } from "./dashboard-read";

/**
 * Drops the cached dashboard reads a write changed, by a key matcher from the feature's
 * query-key factory. A revalidation reaches only a key's mounted readers, so a read off screen
 * is dropped instead: its next reader starts from its page's seed or its own read, never from
 * this session's cached copy. A seed from before the write is not shown either
 * (`noteDroppedReads`). A read on screen revalidates in place instead, so it keeps its rows;
 * dropping it would show its loading state.
 */
export function useDropDashboardReads(): (matches: (key: Arguments) => boolean) => Promise<void> {
  const { mutate, cache } = useSWRConfig();
  return useCallback(
    async (matches) => {
      noteDroppedReads(cache, matches);
      await mutate(matches, undefined, { revalidate: false });
    },
    [mutate, cache]
  );
}
