"use client";

import { Tab, TabList, Tabs } from "@solana/design-system/tabs";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type DashboardHeaderTabCount,
  DashboardHeaderTabsCountContext,
  DashboardHeaderTabsHideContext,
  DashboardHeaderTabsTrailingContext,
} from "@/components/dashboard-header-tabs-context";
import type { DashboardTabVisibility } from "@/lib/dashboard-tab-visibility";
import {
  selectActiveDashboardTab,
  useDashboardTab,
  useDashboardUrlState,
} from "@/lib/dashboard-url-state";

export interface DashboardHeaderTabsConfig {
  /**
   * Tab options in display order; the first tab is the default (no `?tab=` param). A tab naming
   * a capability or a flag is left out where it does not apply (`visibleDashboardTabs`). The
   * shell adds the count a page set for a tab (`useHeaderTabCount`).
   */
  tabs: readonly ({
    id: string;
    label: string;
    count?: DashboardHeaderTabCount;
    /**
     * Left out on mobile viewports, where a link to it snaps back to the default tab: the API
     * playground beside a content tab, which stays.
     */
    desktopOnly?: boolean;
  } & DashboardTabVisibility)[];
  /**
   * Hide the tab list on mobile viewports and snap back to the default tab.
   * Used by the Overview / API Playground pair, where the playground is
   * unavailable on small screens; content tab sets keep their tabs visible.
   */
  hideOnMobile: boolean;
  /**
   * The page narrows the tabs to the ones it has content for (`useHiddenHeaderTabs`); the
   * shell shows a placeholder strip until the page has said, so no tab flashes and leaves.
   */
  filteredByPage?: boolean;
}

/**
 * The route's tab set rendered in the dashboard header nav row, as declared by
 * the page config's `headerTabs`. Tab state lives in the `?tab=` search param
 * and switches shallowly (no RSC refetch) — workspaces re-render off the same
 * URL state and manage their own data refresh. Switching tabs clears the
 * `?page=` param so paginated lists restart on page 1.
 *
 * @param props - The route's header tab configuration.
 * @returns The header tab list, or null on mobile viewports when hidden there.
 */
export function DashboardHeaderTabs({ tabs: allTabs, hideOnMobile }: DashboardHeaderTabsConfig) {
  const { replaceSearchParams } = useDashboardUrlState();
  const [isMobile, setIsMobile] = useState(false);
  const urlTab = useDashboardTab();
  const defaultTabId = allTabs[0].id;
  const tabs = isMobile ? allTabs.filter((tab) => !tab.desktopOnly) : allTabs;
  const activeTab = selectActiveDashboardTab(allTabs, urlTab).id;
  const offScreen = isMobile && allTabs.some((tab) => tab.id === activeTab && tab.desktopOnly);
  const stripRef = useRef<HTMLDivElement>(null);

  // The strip scrolls when its tabs do not fit (a tablet beside the open sidebar), so the
  // selected tab is brought into view: a link to the last tab must not open on a strip that
  // hides which tab it is on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTab is the trigger; the effect reads the selected tab from the DOM.
  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 767px)");
    const updateIsMobile = () => setIsMobile(mediaQuery.matches);

    updateIsMobile();
    mediaQuery.addEventListener("change", updateIsMobile);

    return () => mediaQuery.removeEventListener("change", updateIsMobile);
  }, []);

  useEffect(() => {
    if ((hideOnMobile && isMobile && activeTab !== defaultTabId) || offScreen) {
      replaceSearchParams({ tab: null, page: null });
    }
  }, [hideOnMobile, isMobile, activeTab, defaultTabId, offScreen, replaceSearchParams]);

  if (hideOnMobile && isMobile) {
    return null;
  }

  return (
    <div ref={stripRef} className="contents">
      <Tabs
        bordered={false}
        value={offScreen ? defaultTabId : activeTab}
        onValueChange={(value) => {
          replaceSearchParams({ tab: value === defaultTabId ? null : value, page: null });
        }}
      >
        {/* A tab never wraps: the design's phone keeps "Card or bank through a provider"
          on one line and lets the strip scroll if it must. */}
        {/* From md, 14px under a tab label to its underline, 3px more than above it, as drawn;
          a phone draws 8px above and 11px under. The tab sets its padding inline, hence the
          important. */}
        <TabList className="[&>span]:![translate:var(--active-tab-left)_0] [&>span]:!w-[var(--active-tab-width)] gap-6.5 [&>*]:whitespace-nowrap max-md:[&_[role=tab]]:!pt-2 md:[&_[role=tab]]:!pb-3.5">
          {tabs.map((tab) => (
            <Tab key={tab.id} value={tab.id}>
              <DashboardHeaderTabLabel count={tab.count} label={tab.label} />
            </Tab>
          ))}
        </TabList>
      </Tabs>
    </div>
  );
}

/**
 * A tab's label, and the count a page set for it as a pill after it. The pill is 18px on the
 * label's 14px line, and its negative margins hold that line at 14px, so a count arriving with
 * the page's data never changes the header's height; the design-system `Tab`'s own `badge` is
 * 20px with no margin hook, so it would grow the row. Its spaces are for the tab's name, read
 * "Strategies 2 need action": a flex row draws none.
 */
function DashboardHeaderTabLabel({
  label,
  count,
}: {
  label: string;
  count: DashboardHeaderTabCount | undefined;
}) {
  if (count === undefined) return label;
  return (
    <span className="inline-flex items-center gap-1.5">
      {label}{" "}
      <span className="-my-0.5 inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-fill px-1.5 text-xs font-medium text-primary tabular-nums">
        {count.count} <span className="sr-only">{count.label}</span>
      </span>
    </span>
  );
}

/**
 * Controls a page sets at the right end of its header tab row, such as a list's refresh and
 * view toggle. Portaled into the shell's slot so the page keeps their state; renders nothing
 * until the slot has mounted, and nothing on a route without header tabs.
 */
export function DashboardHeaderTabsTrailing({ children }: { children: ReactNode }) {
  const slot = useContext(DashboardHeaderTabsTrailingContext);
  return slot ? createPortal(children, slot) : null;
}

/** Hides the named header tabs while the calling page is mounted. */
export function useHiddenHeaderTabs(tabIds: readonly string[]) {
  const setHiddenTabIds = useContext(DashboardHeaderTabsHideContext);
  const hiddenKey = tabIds.join(" ");
  useEffect(() => {
    if (setHiddenTabIds === null) return;
    setHiddenTabIds(hiddenKey === "" ? [] : hiddenKey.split(" "));
    return () => setHiddenTabIds(null);
  }, [setHiddenTabIds, hiddenKey]);
}

/**
 * Shows `count` beside the named header tab's label while the calling page is mounted, read
 * aloud as the number then `label`; zero shows none.
 *
 * @param tabId - The tab the count belongs to.
 * @param count - How many; zero clears the tab's count.
 * @param label - What the number counts ("need action"), for screen readers.
 */
export function useHeaderTabCount(tabId: string, count: number, label: string) {
  const setTabCount = useContext(DashboardHeaderTabsCountContext);
  useEffect(() => {
    if (setTabCount === null) return;
    setTabCount(tabId, count > 0 ? { count, label } : null);
    return () => setTabCount(tabId, null);
  }, [setTabCount, tabId, count, label]);
}
