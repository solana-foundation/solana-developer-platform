"use client";

import type { ReactNode } from "react";
import { ApiPlaygroundShellSkeleton } from "@/components/api-playground-shell-skeleton";
import { dashboardWorkspacePlaygroundPanelClassName } from "@/components/dashboard-workspace-panel";
import { useDashboardTab } from "@/lib/dashboard-url-state";

/**
 * The loading view of a route that has an Overview and a Playground tab: the skeleton of the
 * tab the URL names, in that tab's own panel, so the content lands where its skeleton stood.
 *
 * The playground's panel is positioned against the tab shell's frame, so its skeleton sits in
 * the same two frames `DashboardWorkspaceTabShell` draws; without them the panel would fill the
 * whole page section, header included.
 *
 * @param props.overview - The Overview tab's skeleton, in its own panel.
 */
export function DashboardTabRouteSkeleton({ overview }: { overview: ReactNode }) {
  return useDashboardTab() === "playground" ? (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="relative min-h-0 flex-1">
        <div className={dashboardWorkspacePlaygroundPanelClassName}>
          <ApiPlaygroundShellSkeleton />
        </div>
      </div>
    </div>
  ) : (
    overview
  );
}
