"use client";

import type { ReactNode } from "react";
import { ApiPlaygroundShellSkeleton } from "@/components/api-playground-shell-skeleton";
import { dashboardWorkspacePlaygroundPanelClassName } from "@/components/dashboard-workspace-panel";
import { useDashboardTab } from "@/lib/dashboard-url-state";

/**
 * The loading view of a route that has an Overview and a Playground tab: the skeleton of the
 * tab the URL names, in that tab's own panel, so the content lands where its skeleton stood.
 *
 * @param props.overview - The Overview tab's skeleton, in its own panel.
 */
export function DashboardTabRouteSkeleton({ overview }: { overview: ReactNode }) {
  return useDashboardTab() === "playground" ? (
    <div className={dashboardWorkspacePlaygroundPanelClassName}>
      <ApiPlaygroundShellSkeleton />
    </div>
  ) : (
    overview
  );
}
