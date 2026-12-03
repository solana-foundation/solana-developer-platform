import type { DashboardFlags } from "@/flags/dashboard";
import type { MessageKey } from "@/i18n/messages";
import { DASHBOARD_MARKETS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";

/**
 * Earn's view tabs in display order. The first is the default and carries no `?tab=`. A tab
 * naming a flag shows only while that flag is on: Cash lists custody wallets, so it follows the
 * custody flag the way every wallet surface does.
 */
export const EARN_TABS = [
  { id: "strategies", labelKey: "DashboardMarkets.earn.tabs.strategies" },
  { id: "cash", labelKey: "DashboardMarkets.earn.tabs.cash", flag: "custody" },
  { id: "movements", labelKey: "DashboardMarkets.earn.tabs.movements" },
  { id: "customers", labelKey: "DashboardMarkets.earn.tabs.customers" },
  { id: "integration", labelKey: "DashboardMarkets.earn.tabs.integration" },
] as const satisfies readonly { id: string; labelKey: MessageKey; flag?: keyof DashboardFlags }[];

export type EarnTabId = (typeof EARN_TABS)[number]["id"];

/**
 * Earn's tabs the deployment runs, in display order, as the header strip lists them: a tab naming
 * a flag needs that flag on. Earn's tabs name no capability, so a member's access removes none.
 *
 * @param flags - The deployment's flag snapshot.
 * @returns The tabs to offer.
 */
export function visibleEarnTabs(flags: DashboardFlags) {
  return EARN_TABS.filter((tab) => !("flag" in tab) || flags[tab.flag]);
}

/** The query parameter that names the movement a "View in Earn" link opens. */
export const EARN_MOVEMENT_PARAM = "transaction";

/** The query parameter that preselects a strategy on the Integration tab. */
export const EARN_STRATEGY_PARAM = "strategy";

/**
 * The href of one Earn tab, project-less like every dashboard href (`useProjectHref` scopes it).
 *
 * @param tab - The tab to open. The default tab adds no `?tab=`.
 * @param params - Further query parameters for the tab, such as the movement to show.
 * @returns The tab's href.
 *
 * @example
 * ```ts
 * earnTabHref("movements", { [EARN_MOVEMENT_PARAM]: movementId });
 * // "/dashboard/markets/earn?tab=movements&transaction=…"
 * ```
 */
export function earnTabHref(tab: EarnTabId, params?: Readonly<Record<string, string>>): string {
  const query = new URLSearchParams(tab === EARN_TABS[0].id ? undefined : { tab });
  for (const [key, value] of Object.entries(params ?? {})) query.set(key, value);
  const search = query.toString();
  return search === ""
    ? DASHBOARD_MARKETS_SUBNAV_HREFS.earn
    : `${DASHBOARD_MARKETS_SUBNAV_HREFS.earn}?${search}`;
}
