"use client";

import type { ComponentProps } from "react";
import { integrationTabFamilies } from "@/app/(session)/dashboard/[projectId]/integrations/integration-sections";
import { getDashboardPageConfig } from "@/components/dashboard-header";
import { resolvePageLoadingComponent } from "@/components/dashboard-page-loading";
import { FullscreenLoadingIndicator } from "@/components/fullscreen-loading-indicator";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { DashboardFlags } from "@/flags/dashboard";
import { useTranslations } from "@/i18n/provider";
import { resolveDashboardLoadingRoute } from "@/lib/dashboard-navigation-loading";
import { useDashboardPathname } from "@/lib/use-dashboard-project";

// Preparation, scope reconciliation, and a lost organization all paint the same destination.
export function DashboardLoadingScreen({
  pathname,
  flags,
  ...props
}: {
  pathname: string;
  flags?: DashboardFlags;
} & Omit<
  ComponentProps<typeof FullscreenLoadingIndicator>,
  "children" | "contentWidthClass" | "hideTitle"
>) {
  const t = useTranslations();
  const beforeHash = pathname.split("#")[0];
  const queryStart = beforeHash.indexOf("?");
  const path = queryStart === -1 ? beforeHash : beforeHash.slice(0, queryStart);
  // A query names a page other than this URL (`/workspace-loading` paints its return path), so
  // the skeleton draws that query's tab rather than reading this URL's.
  const tab =
    queryStart === -1 ? undefined : new URLSearchParams(beforeHash.slice(queryStart)).get("tab");
  const route = resolveDashboardLoadingRoute(path) ?? "home";
  const PageLoading = resolvePageLoadingComponent(route);
  const config = getDashboardPageConfig(
    path,
    t,
    flags ? integrationTabFamilies(flags) : [],
    flags?.payments,
    flags?.ramps
  );

  return (
    <FullscreenLoadingIndicator
      {...props}
      contentWidthClass={config.contentWidthClass ?? "max-w-5xl"}
      hideTitle={config.hideTitle}
    >
      <PageLoading assetProfilesEnabled={flags?.assetProfiles} flags={flags} tab={tab} />
    </FullscreenLoadingIndicator>
  );
}

export function DashboardScopeLoadingScreen() {
  const pathname = useDashboardPathname();
  const { flags, isSidebarOpen } = useDashboardWorkspace();
  return (
    <DashboardLoadingScreen
      pathname={pathname}
      flags={flags}
      isSidebarOpen={isSidebarOpen}
      allowDelayedReload
    />
  );
}
