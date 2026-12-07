"use client";

import { createContext } from "react";

/**
 * The shell's slot at the right end of the header tab row, once it has mounted; null on a
 * route without header tabs. `DashboardHeaderTabsTrailing` portals a page's controls into it.
 */
export const DashboardHeaderTabsTrailingContext = createContext<HTMLElement | null>(null);

/**
 * Hides some of the route's header tabs, for a page whose data leaves them empty; null outside
 * the shell. `useHiddenHeaderTabs` sets it and clears it (null: not yet said) on unmount.
 */
export const DashboardHeaderTabsHideContext = createContext<
  ((tabIds: readonly string[] | null) => void) | null
>(null);

/** A count a page shows beside one header tab's label. */
export interface DashboardHeaderTabCount {
  /** How many, above zero: with nothing to count the page clears the tab's count instead. */
  count: number;
  /** What the number counts, read after it ("need action"); screen readers only. */
  label: string;
}

/**
 * Sets or clears (null) one header tab's count; null outside the shell. `useHeaderTabCount`
 * sets it and clears it on unmount.
 */
export const DashboardHeaderTabsCountContext = createContext<
  ((tabId: string, count: DashboardHeaderTabCount | null) => void) | null
>(null);
