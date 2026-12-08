import { dashboardRequest } from "./dashboard-fetch";
import { createEarnClient } from "./earn-client";

/**
 * The dashboard's Earn client: every core Earn call goes to this project's dashboard routes
 * (`/api/dashboard/markets/earn/*`, `/api/dashboard/operations`), which forward it to the API.
 */
export const earnDashboardClient = createEarnClient((path, init) => {
  let dashboardPath: string;
  if (path.startsWith("/v1/earn/")) {
    dashboardPath = path.replace("/v1/earn/", "/api/dashboard/markets/earn/");
  } else if (
    path === "/v1/operations" ||
    path.startsWith("/v1/operations?") ||
    path.startsWith("/v1/operations/")
  ) {
    dashboardPath = path.replace("/v1/operations", "/api/dashboard/operations");
  } else {
    throw new Error("Unsupported Earn client path");
  }
  return dashboardRequest(dashboardPath, init ?? {});
});
