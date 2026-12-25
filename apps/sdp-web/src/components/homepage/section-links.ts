import { DASHBOARD_SIDE_NAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { dashboardPageHref } from "./homepage-links";

/**
 * Where each section's "more" link opens. Fixed product routes, whatever the signup state: a
 * signed-out visitor is sent through sign-in by the dashboard's own guard.
 *
 * Apart from `homepage-links`, which the browser loads: it has no use for the dashboard's routes.
 */
export const SECTION_LINKS = {
  issuance: dashboardPageHref(DASHBOARD_SIDE_NAV_HREFS.issuance),
  markets: dashboardPageHref(DASHBOARD_SIDE_NAV_HREFS.markets),
  // TODO: no page, redirect or rewrite serves /policies yet, so this link ends on a missing page
  // after sign-in. Point it at the policy documentation or create the page.
  policies: "/policies",
} as const satisfies Record<string, string>;
