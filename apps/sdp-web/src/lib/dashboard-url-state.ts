"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

const DASHBOARD_URL_STATE_EVENT = "sdp-dashboard-url-state";

function getSearchSnapshot(): string {
  if (typeof window === "undefined") {
    return "";
  }

  return window.location.search;
}

function subscribe(onStoreChange: () => void) {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handleChange = () => onStoreChange();

  window.addEventListener("popstate", handleChange);
  window.addEventListener(DASHBOARD_URL_STATE_EVENT, handleChange);

  return () => {
    window.removeEventListener("popstate", handleChange);
    window.removeEventListener(DASHBOARD_URL_STATE_EVENT, handleChange);
  };
}

function emitUrlStateChange() {
  if (typeof window === "undefined") {
    return;
  }

  window.dispatchEvent(new Event(DASHBOARD_URL_STATE_EVENT));
}

/**
 * Re-reads the URL after every App Router navigation. `<Link>` updates history
 * without a popstate or store event, so without this a page reached by a
 * `?tab=` link keeps rendering the tab it had before the URL changed. Mount
 * once, in the dashboard shell.
 */
export function useSyncDashboardUrlStateWithRouter(): void {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname and search are trigger-only deps — each navigation re-reads the URL, the values aren't read inside.
  useEffect(() => {
    emitUrlStateChange();
  }, [pathname, search]);
}

/**
 * Applies search-param updates to the current URL via the native History API,
 * so the change stays shallow (no RSC refetch). Both calls pass `null` state so
 * Next.js's patch records the URL as its own: handing it Next's history state
 * makes the patch treat the call as internal and skip it, and the router's copy
 * of the URL then lags, so the next server render (a server action's answer, a
 * refresh) writes the stale URL back over the address bar.
 *
 * @param updates - Param values to set; null or blank values delete the param.
 * @param mode - "push" adds a history entry, "replace" rewrites the current one.
 */
function applySearchParamUpdates(updates: Record<string, string | null>, mode: "push" | "replace") {
  if (typeof window === "undefined") {
    return;
  }

  const nextParams = new URLSearchParams(window.location.search);

  for (const [key, value] of Object.entries(updates)) {
    if (value?.trim()) {
      nextParams.set(key, value);
    } else {
      nextParams.delete(key);
    }
  }

  const nextQuery = nextParams.toString();
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;

  if (nextUrl === currentUrl) {
    return;
  }
  if (mode === "push") {
    window.history.pushState(null, "", nextUrl);
  } else {
    window.history.replaceState(null, "", nextUrl);
  }
  emitUrlStateChange();
}

/**
 * Re-reads the page from the server like `router.refresh()`, keeping the shallow params.
 * A shallow replace leaves Next's own copy of the URL behind, and a refresh writes that copy
 * back, so a tab picked since the page loaded would fall back to the first one. A replace to
 * the live URL instead fetches the page afresh and moves Next's copy along in one action.
 * (Handing Next the URL through `history.replaceState` first does not work: its patch starts
 * a history restore, whose cached render can land after the refresh and undo it.)
 *
 * @param router - The App Router instance from `useRouter`.
 */
export function refreshKeepingDashboardUrl(router: {
  refresh: () => void;
  replace: (href: string, options?: { scroll?: boolean }) => void;
}): void {
  if (typeof window === "undefined") {
    router.refresh();
    return;
  }
  const { pathname, search, hash } = window.location;
  router.replace(`${pathname}${search}${hash}`, { scroll: false });
}

/**
 * Reads the active dashboard tab straight from the current URL, bypassing the
 * reactive snapshot behind `useDashboardTab`. Use where the snapshot can lag
 * the real URL: App Router `<Link>` navigation fires no popstate/custom event.
 *
 * @returns The live `?tab=` value, or null when absent (or on the server).
 */
export function readDashboardTabFromUrl(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  return new URLSearchParams(window.location.search).get("tab");
}

/**
 * Subscribes to a single search param, snapshotting just its value so
 * unrelated search-param churn (filters, pagination, other params) never
 * re-renders the subscriber.
 *
 * The server render and hydration read the request's own query from the router, so a page
 * opened on `?tab=…` is rendered on that tab from its first paint instead of on the default
 * tab until the browser takes over.
 *
 * @param name - The search param to read.
 * @returns The param's current value, or null when absent.
 */
export function useDashboardSearchParam(name: string): string | null {
  const requested = useSearchParams().get(name);
  return useSyncExternalStore(
    subscribe,
    () => new URLSearchParams(getSearchSnapshot()).get(name),
    () => requested
  );
}

/**
 * Applies search-param updates to the current URL as a shallow history
 * replacement; no-ops when nothing would change. Non-hook counterpart of
 * `useDashboardUrlState().replaceSearchParams` for call sites that must not
 * subscribe to the whole search string.
 *
 * @param updates - Param values to set; null or blank values delete the param.
 */
export function replaceDashboardSearchParams(updates: Record<string, string | null>): void {
  applySearchParamUpdates(updates, "replace");
}

/**
 * Reads the active dashboard tab from the URL's `?tab=` param. Every tab-aware
 * surface (header tabs, tab shell, workspaces) derives from this hook so the
 * `?tab=` contract lives in one place; call sites compare against their own
 * tab ids.
 *
 * @returns The active tab id, or null when the default tab is selected.
 */
export function useDashboardTab(): string | null {
  return useDashboardSearchParam("tab");
}

/**
 * Picks which of a route's tabs the shallow `?tab=` state selects: the entry
 * the param names when it matches one, otherwise the first entry — the default
 * tab, which carries no param. Shared by the header tab strip and the
 * workspace panel shell so the two can never disagree about the active tab.
 *
 * @param tabs - The route's tab entries in display order.
 * @param urlTab - The current `?tab=` value from `useDashboardTab`.
 * @returns The active tab entry.
 */
export function selectActiveDashboardTab<T extends { id: string }>(
  tabs: readonly T[],
  urlTab: string | null
): T {
  const match = tabs.find((tab) => tab.id === urlTab);
  return match === undefined ? tabs[0] : match;
}

export function useDashboardUrlState() {
  const requested = useSearchParams().toString();
  const search = useSyncExternalStore(subscribe, getSearchSnapshot, () => requested);

  const searchParams = useMemo(() => new URLSearchParams(search), [search]);

  const replaceSearchParams = useCallback((updates: Record<string, string | null>) => {
    applySearchParamUpdates(updates, "replace");
  }, []);

  const pushSearchParams = useCallback((updates: Record<string, string | null>) => {
    applySearchParamUpdates(updates, "push");
  }, []);

  return {
    searchParams,
    replaceSearchParams,
    pushSearchParams,
  };
}
