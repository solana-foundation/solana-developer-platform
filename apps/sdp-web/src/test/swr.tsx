import { act } from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import useSWR, { type Key, SWRConfig } from "swr";
import { vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { required } from "./required";

/**
 * An SWR cache of its own for one render; pass as `render`'s `wrapper` or wrap a tree. Without
 * it, a read one test cached (and its dedupe window) answers the next test's read.
 */
export function FreshSWRCache({ children }: { children: ReactNode }) {
  return <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>;
}

/**
 * The dashboard's own SWR defaults (`DASHBOARD_SWR_CONFIG`) over a cache of their own for one
 * render. A test of a poll's cadence, or of what a read shows once its key changes, runs under
 * these: SWR's bare defaults dedupe and keep previous data differently.
 */
export function DashboardSWRCache({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>{children}</SWRConfig>
  );
}

/**
 * Returns focus to the window, as the browser does when the user comes back to the tab, once the
 * dashboard's focus throttle has passed since the reads mounted, so every mounted read that
 * revalidates on focus reads again. Undo with `vi.restoreAllMocks()`.
 */
export function refocusAfterThrottle(): void {
  const later = Date.now() + required(DASHBOARD_SWR_CONFIG.focusThrottleInterval) + 1;
  vi.spyOn(Date, "now").mockReturnValue(later);
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
}

/**
 * A read of `swrKey` an earlier screen left in the SWR cache it is mounted under, for a test of
 * what a write drops. It reads once, from no network, and never again on its own; its text is
 * "cached" while the cache holds that read and "dropped" once the cache no longer does.
 *
 * @param props.name - Its accessible name, for `getByLabelText`.
 */
export function CachedRead({ name, swrKey }: { name: string; swrKey: Key }) {
  const { data } = useSWR(swrKey, async () => "cached", {
    keepPreviousData: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
  const [wasCached, setWasCached] = useState(false);
  useEffect(() => {
    if (data !== undefined) setWasCached(true);
  }, [data]);
  let shown = "reading";
  if (data !== undefined) shown = data;
  else if (wasCached) shown = "dropped";
  return <output aria-label={name}>{shown}</output>;
}
