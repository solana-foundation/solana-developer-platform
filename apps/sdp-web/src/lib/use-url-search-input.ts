"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useDashboardUrlState } from "./dashboard-url-state";
import { useDebounce } from "./use-debounce";

/**
 * A search box kept in one URL param: typing writes the normalized value to the URL once it
 * settles for `debounceMs`, and a URL change from elsewhere (back, a link, a cleared filter)
 * replaces what the box shows. `normalize` must be a stable function.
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
  const [value, setValue] = useState(() => normalize(searchParams.get(param) ?? ""));
  const debounced = useDebounce(normalize(value), debounceMs);
  const lastUrlValueRef = useRef(normalize(searchParams.get(param) ?? ""));
  // Set while the box takes a value from the URL, so its debounce does not write it back.
  const syncingFromUrlRef = useRef<string | null>(null);

  useEffect(() => {
    const urlValue = normalize(searchParams.get(param) ?? "");
    if (urlValue === lastUrlValueRef.current) return;
    lastUrlValueRef.current = urlValue;
    syncingFromUrlRef.current = urlValue;
    setValue(urlValue);
  }, [normalize, param, searchParams]);

  useEffect(() => {
    if (syncingFromUrlRef.current !== null) {
      if (debounced === syncingFromUrlRef.current) syncingFromUrlRef.current = null;
      return;
    }
    if (debounced === lastUrlValueRef.current) return;
    lastUrlValueRef.current = debounced;
    replaceSearchParams({ [param]: debounced || null });
  }, [debounced, param, replaceSearchParams]);

  const update = useCallback((next: string) => {
    syncingFromUrlRef.current = null;
    setValue(next);
  }, []);

  const clear = useCallback(() => {
    lastUrlValueRef.current = "";
    syncingFromUrlRef.current = null;
    setValue("");
    replaceSearchParams({ [param]: null });
  }, [param, replaceSearchParams]);

  return { value, update, clear };
}
