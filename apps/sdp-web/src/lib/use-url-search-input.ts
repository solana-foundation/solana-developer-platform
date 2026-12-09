"use client";

import { useCallback, useEffect, useState } from "react";
import { useDashboardUrlState } from "./dashboard-url-state";
import { useDebounce } from "./use-debounce";

/**
 * A search box kept in one URL param: typing writes the normalized value to the URL once it
 * settles for `debounceMs`, and a URL change from elsewhere (back, a link, a cleared filter)
 * replaces what the box shows.
 *
 * @returns The box's `value`, `update` for its input, and `clear`, which empties the box and the
 *   param at once.
 */
export function useUrlSearchInput(
  param: string,
  debounceMs: number,
  normalize: (raw: string) => string
) {
  const { searchParams, replaceSearchParams } = useDashboardUrlState();
  const urlValue = normalize(searchParams.get(param) ?? "");
  const [value, setValue] = useState(urlValue);
  const [seenUrlValue, setSeenUrlValue] = useState(urlValue);
  // What the box last wrote to the URL, so its own write coming back is not taken as a change.
  const [written, setWritten] = useState<string | null>(null);
  if (urlValue !== seenUrlValue) {
    setSeenUrlValue(urlValue);
    if (urlValue !== written) {
      setWritten(null);
      setValue(urlValue);
    }
  }

  const normalized = normalize(value);
  const debounced = useDebounce(normalized, debounceMs);

  useEffect(() => {
    // Only a settled value is written: just after the URL replaced the box, the debounce still
    // holds what was typed before.
    if (debounced !== normalized || debounced === urlValue) return;
    setWritten(debounced);
    replaceSearchParams({ [param]: debounced || null });
  }, [debounced, normalized, urlValue, param, replaceSearchParams]);

  const update = useCallback((next: string) => setValue(next), []);

  const clear = useCallback(() => {
    setValue("");
    setWritten("");
    replaceSearchParams({ [param]: null });
  }, [param, replaceSearchParams]);

  return { value, update, clear };
}
