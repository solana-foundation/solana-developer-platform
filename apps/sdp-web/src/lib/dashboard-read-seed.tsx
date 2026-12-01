import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import type { DashboardReadSeed } from "./seed-dashboard-read";

/**
 * Gives the reads under it their first value from the server. A seed is used only while the
 * browser's cache has nothing for the key; from then on the browser owns the data.
 */
export function DashboardReadSeeds({
  seeds,
  children,
}: {
  seeds: readonly DashboardReadSeed[];
  children: ReactNode;
}) {
  return <SWRConfig value={{ fallback: Object.fromEntries(seeds) }}>{children}</SWRConfig>;
}
