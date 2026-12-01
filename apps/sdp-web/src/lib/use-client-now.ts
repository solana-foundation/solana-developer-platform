"use client";

import { useLayoutEffect, useState } from "react";

/**
 * The current time, read only in the browser: null on the server render and the first client
 * render, so the two agree, then refreshed every `intervalMs` so a relative age keeps counting.
 * The first read runs in a layout effect, so React re-renders with the time before the browser
 * paints: a component mounted on the client (a dialog, a tab) never shows its timeless frame.
 */
export function useClientNow(intervalMs: number): number | null {
  const [now, setNow] = useState<number | null>(null);
  useLayoutEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}
