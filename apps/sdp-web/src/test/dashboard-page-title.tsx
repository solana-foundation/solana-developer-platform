import { type ReactNode, useState } from "react";
import {
  DashboardPageTitleContext,
  type DashboardPageTitleOverride,
} from "@/components/dashboard-page-title-context";

/**
 * Stands in for the shell's header: shows what a page hands `DashboardPageTitle` (its title,
 * the title's editor while it has one, its badge and its actions) in a `banner`.
 */
export function DashboardHeaderHost({ children }: { children: ReactNode }) {
  const [header, setHeader] = useState<DashboardPageTitleOverride | null>(null);
  return (
    <DashboardPageTitleContext.Provider value={setHeader}>
      {header ? (
        <header>
          <h1>{header.title}</h1>
          {header.titleEditor}
          {header.badge}
          {header.actions}
        </header>
      ) : null}
      {children}
    </DashboardPageTitleContext.Provider>
  );
}
