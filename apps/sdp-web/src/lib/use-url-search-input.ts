"use client";

import { useCallback, useEffect, useState } from "react";
import { useDashboardUrlState } from "./dashboard-url-state";
import { useDebounce } from "./use-debounce";

export function useUrlSearchInput(
  param: string,
  debounceMs: number,
  normalize: (raw: string) => string
) {
  const { searchParams, replaceSearchParams } = useDashboardUrlState();
  const urlValue = normalize(searchParams.get(param) ?? "");
  const [value, setValue] = useState(urlValue);
  const [seenUrlValue, setSeenUrlValue] = useState(urlValue);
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
