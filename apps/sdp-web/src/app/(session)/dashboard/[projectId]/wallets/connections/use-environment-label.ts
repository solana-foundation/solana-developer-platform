"use client";

import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";

export function useEnvironmentLabel(): string {
  const { sdpEnvironment } = useDashboardWorkspace();
  const t = useTranslations();
  return t(
    sdpEnvironment === "production" ? "DashboardCustody.production" : "DashboardCustody.sandbox"
  );
}
