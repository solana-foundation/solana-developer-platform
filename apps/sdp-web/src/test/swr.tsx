import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";

/**
 * An SWR cache of its own for one render; pass as `render`'s `wrapper` or wrap a tree. Without
 * it, a read one test cached (and its dedupe window) answers the next test's read.
 */
export function FreshSWRCache({ children }: { children: ReactNode }) {
  return <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>;
}

/**
 * The dashboard's own SWR defaults (`DASHBOARD_SWR_CONFIG`) over a cache of their own for one
 * render. A test of a poll's cadence, or of what a read shows once its key changes, runs under
 * these: SWR's bare defaults dedupe and keep previous data differently.
 */
export function DashboardSWRCache({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>{children}</SWRConfig>
  );
}
