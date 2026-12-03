"use client";

import { Tab, TabList, Tabs } from "@solana/design-system/tabs";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  DashboardHeaderTabsHideContext,
  DashboardHeaderTabsTrailingContext,
} from "@/components/dashboard-header-tabs-trailing-context";
import type { DashboardFlags } from "@/flags/dashboard";
import type { DashboardCapabilities } from "@/lib/dashboard-access";
import {
  selectActiveDashboardTab,
  useDashboardTab,
  useDashboardUrlState,
} from "@/lib/dashboard-url-state";

/** What decides whether a member sees a tab: a capability they must hold, a flag that must be on. */
interface DashboardTabVisibility {
  capability?: keyof DashboardCapabilities;
  flag?: keyof DashboardFlags;
}

/**
 * The tabs a member sees, in order: a tab naming a capability needs the member to hold it, as a
 * header action does, and a tab naming a flag needs the deployment to run that module. Shared by
 * the header strip and the workspace that renders the active panel, so they never disagree.
 *
 * @param tabs - The route's tab entries in display order.
 * @param capabilities - The member's capabilities.
 * @param flags - The deployment's flag snapshot.
 * @returns The visible tab entries, in the same order.
 */
export function visibleDashboardTabs<Tab extends { id: string } & DashboardTabVisibility>(
  tabs: readonly Tab[],
  capabilities: DashboardCapabilities,
  flags: DashboardFlags
): Tab[] {
  return tabs.filter(
    (tab) =>
      (tab.capability === undefined || capabilities[tab.capability]) &&
      (tab.flag === undefined || flags[tab.flag])
  );
}

export interface DashboardHeaderTabsConfig {
  /**
   * Tab options in display order; the first tab is the default (no `?tab=` param). A tab naming
   * a capability or a flag is left out where it does not apply (`visibleDashboardTabs`).
   */
  tabs: readonly ({ id: string; label: string } & DashboardTabVisibility)[];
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
export function DashboardHeaderTabs({ tabs, hideOnMobile }: DashboardHeaderTabsConfig) {
  const { replaceSearchParams } = useDashboardUrlState();
  const [isMobile, setIsMobile] = useState(false);
  const urlTab = useDashboardTab();
  const defaultTabId = tabs[0].id;
  const activeTab = selectActiveDashboardTab(tabs, urlTab).id;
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
    if (hideOnMobile && isMobile && activeTab !== defaultTabId) {
      replaceSearchParams({ tab: null, page: null });
    }
  }, [hideOnMobile, isMobile, activeTab, defaultTabId, replaceSearchParams]);

  if (hideOnMobile && isMobile) {
    return null;
  }

  return (
    <div ref={stripRef} className="contents">
      <Tabs
        bordered={false}
        value={activeTab}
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
              {tab.label}
            </Tab>
          ))}
        </TabList>
      </Tabs>
    </div>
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
