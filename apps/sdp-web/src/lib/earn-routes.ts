import { isTerminalOperationStatus, type Operation } from "@sdp/types/operations";
import type { ActivityScope } from "@sdp/types/unified-transactions";
import type { MessageKey } from "@/i18n/messages";
import { DASHBOARD_MARKETS_SUBNAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { transactionHref } from "@/lib/payments-routes";

/**
 * Earn's view tabs in display order. The first is the default and carries no `?tab=`, and a
 * `?tab=` naming no tab here (a stale `?tab=cash`) opens it.
 */
export const EARN_TABS = [
  { id: "strategies", labelKey: "DashboardMarkets.earn.tabs.strategies" },
  { id: "movements", labelKey: "DashboardMarkets.earn.tabs.movements" },
  { id: "customers", labelKey: "DashboardMarkets.earn.tabs.customers" },
  { id: "integration", labelKey: "DashboardMarkets.earn.tabs.integration" },
] as const satisfies readonly { id: string; labelKey: MessageKey }[];

export type EarnTabId = (typeof EARN_TABS)[number]["id"];

/**
 * The query parameter that names the movement a "View in Earn" link opens. Movements drops it
 * once that row scrolls into view, so it marks the row for that visit only.
 */
export const EARN_MOVEMENT_PARAM = "transaction";

/** A cancellation receipt links to the balance of this exact position. */
export const EARN_POSITION_PARAM = "position";

/** The query parameter that preselects a strategy on the Embed tab. */
export const EARN_STRATEGY_PARAM = "strategy";

/**
 * The query parameters that open a strategy record's action section, spent once read: withdraw
 * from a position (its id), redeem a position's par intermediate (its id), cancel a pending
 * withdrawal (its operation id), or deposit (`1`).
 */
export const EARN_ACTION_PARAMS = {
  withdraw: "withdraw",
  redeem: "redeem",
  cancel: "cancel",
  deposit: "deposit",
} as const;

/**
 * The href of one Earn tab, project-less like every dashboard href (`useProjectHref` scopes it).
 *
 * @param tab - The tab to open. The default tab adds no `?tab=`.
 * @param params - Further query parameters for the tab, such as the movement to show.
 * @returns The tab's href.
 *
 * @example
 * ```ts
 * earnTabHref("customers");
 * // "/dashboard/markets/earn?tab=customers"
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

/**
 * The href of one strategy's record page, project-less like every dashboard href.
 *
 * @param strategyId - The strategy's id, as discovery returns it.
 * @param params - Query parameters for the record, such as the action to open
 *   (`EARN_ACTION_PARAMS`).
 * @returns The record page's href.
 *
 * @example
 * ```ts
 * earnStrategyHref("earn_strategy_1", { [EARN_ACTION_PARAMS.withdraw]: "pos_1" });
 * // "/dashboard/markets/earn/earn_strategy_1?withdraw=pos_1"
 * ```
 */
export function earnStrategyHref(
  strategyId: string,
  params?: Readonly<Record<string, string>>
): string {
  const path = `${DASHBOARD_MARKETS_SUBNAV_HREFS.earn}/${encodeURIComponent(strategyId)}`;
  const search = new URLSearchParams(params).toString();
  return search === "" ? path : `${path}?${search}`;
}

/**
 * Where a pending withdrawal is cancelled: its strategy's record page, with the section open.
 *
 * @param operationId - The withdrawal's operation id.
 * @param strategyId - Its strategy, or undefined once the shelf no longer lists it: the
 *   Strategies tab then holds the position, whose row opens the same section in place.
 * @returns The page's href.
 */
export function earnCancelHref(operationId: string, strategyId: string | undefined): string {
  const params = { [EARN_ACTION_PARAMS.cancel]: operationId };
  return strategyId === undefined
    ? earnTabHref("strategies", params)
    : earnStrategyHref(strategyId, params);
}

/**
 * The href that opens one movement's row on Movements, marked for that visit
 * (`EARN_MOVEMENT_PARAM`).
 *
 * @param id - The operation id, or the `earn.movement` reference, the row matches.
 * @param scope - Explicit for treasury actions, since shallow tab navigation keeps the current scope.
 * @returns The Movements tab's href.
 */
export function earnMovementHref(id: string, scope?: ActivityScope): string {
  const params: Record<string, string> = { [EARN_MOVEMENT_PARAM]: id };
  if (scope) params.scope = scope;
  return earnTabHref("movements", params);
}

/**
 * Where an Earn movement's row opens outside Earn's Activity: its transaction's page, as every
 * activity row does, once it has ended and SDP has recorded it; before then its row on Earn's
 * Activity, where work in flight is reviewed.
 *
 * @param operation - The movement's operation.
 * @returns The row's href.
 */
export function earnMovementRowHref(
  operation: Pick<Operation, "id" | "status" | "resourceRef">
): string {
  return isTerminalOperationStatus(operation.status) &&
    operation.resourceRef?.kind === "earn.movement"
    ? transactionHref(operation.resourceRef.id)
    : earnMovementHref(operation.id);
}
