import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";

const API_KEY_ROW_IDS = [
  "api-key-row-1",
  "api-key-row-2",
  "api-key-row-3",
  "api-key-row-4",
  "api-key-row-5",
];

const API_KEY_STEP_IDS = ["api-key-step-1", "api-key-step-2", "api-key-step-3", "api-key-step-4"];

const API_KEY_SUMMARY_ROW_IDS = [
  "api-key-summary-row-1",
  "api-key-summary-row-2",
  "api-key-summary-row-3",
  "api-key-summary-row-4",
  "api-key-summary-row-5",
  "api-key-summary-row-6",
  "api-key-summary-row-7",
  "api-key-summary-row-8",
];

/** The keys table while it loads; it sits inside the `@container/api-keys` wrapper. */
export function ApiKeysTableSkeleton() {
  return (
    <div aria-busy="true" data-loading-api-key-table>
      <div className="flex items-center gap-4 border-b border-border-default py-3">
        <SkeletonBlock className="h-3 w-10" />
        <SkeletonBlock className="ml-auto hidden h-3 w-16 @2xl/api-keys:block" />
        <SkeletonBlock className="hidden h-3 w-14 @2xl/api-keys:ml-24 @2xl/api-keys:block @2xl/api-keys:mr-14" />
      </div>
      <div className="divide-y divide-border-default">
        {API_KEY_ROW_IDS.map((id) => (
          <div key={id} className="flex min-h-16 items-start gap-4 py-3" data-loading-table-row>
            <div className="min-w-0 flex-1 space-y-2">
              <SkeletonBlock className="h-4 w-full max-w-48" />
              <SkeletonBlock className="h-3 w-2/3 max-w-56" />
            </div>
            <SkeletonBlock className="hidden h-3 w-16 @2xl/api-keys:block" />
            <SkeletonBlock className="hidden h-3 w-24 @2xl/api-keys:ml-8 @2xl/api-keys:block" />
            <SkeletonBlock className="size-4 shrink-0" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ApiKeysListSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel
      className="flex flex-col gap-6"
      data-loading-layout="api-keys-list"
      aria-busy="true"
    >
      <div className="flex items-center justify-between gap-3">
        <SkeletonBlock className="h-control-sm w-20 rounded-control" />
        <SkeletonBlock className="h-control-sm min-w-0 flex-1 rounded-control sm:w-56 sm:flex-none" />
      </div>
      <div className="@container/api-keys min-w-0">
        <ApiKeysTableSkeleton />
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

const API_KEY_ACCESS_ROW_IDS = [
  "api-key-access-row-1",
  "api-key-access-row-2",
  "api-key-access-row-3",
  "api-key-access-row-4",
  "api-key-access-row-5",
  "api-key-access-row-6",
];

const API_KEY_DETAIL_ROW_IDS = [
  "api-key-detail-row-1",
  "api-key-detail-row-2",
  "api-key-detail-row-3",
  "api-key-detail-row-4",
];

export function ApiKeyDetailSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel
      className="flex flex-col"
      data-loading-layout="api-key-detail"
      aria-busy="true"
    >
      <div className="flex min-w-0 flex-col gap-8">
        <SkeletonBlock className="-mt-3 h-4 w-72 max-w-full" />
        <section className="flex flex-col gap-3.5 pt-5.5">
          <SkeletonBlock className="h-5 w-20" />
          <div className="flex flex-col">
            {API_KEY_ACCESS_ROW_IDS.map((id) => (
              <div key={id} className="flex min-h-8 items-center gap-4 py-1.5">
                <SkeletonBlock className="h-4 w-28" />
                <SkeletonBlock className="ml-auto size-4" />
                <SkeletonBlock className="size-4" />
                <SkeletonBlock className="size-4" />
              </div>
            ))}
          </div>
        </section>
        <section className="flex flex-col gap-3.5 pt-5.5" data-loading-section="wallets">
          <SkeletonBlock className="h-5 w-20" />
          <div className="flex flex-col gap-1">
            <SkeletonBlock className="h-4 w-40" />
            <SkeletonBlock className="h-3 w-56 max-w-full" />
          </div>
        </section>
        <section className="flex flex-col gap-3.5 pt-5.5" data-loading-section="allowed-ips">
          <SkeletonBlock className="h-5 w-24" />
          <SkeletonBlock className="h-4 w-16" />
        </section>
        <section className="flex flex-col gap-3.5 pt-5.5" data-loading-section="details">
          <SkeletonBlock className="h-5 w-16" />
          <div className="flex flex-col">
            {API_KEY_DETAIL_ROW_IDS.map((id) => (
              <div
                key={id}
                className="flex items-center justify-between gap-4 border-b border-border-subtle py-2.5 last:border-b-0"
              >
                <SkeletonBlock className="h-3 w-16" />
                <SkeletonBlock className="h-4 w-32" />
              </div>
            ))}
          </div>
        </section>
        <section className="flex flex-col gap-3.5 pt-5.5" data-loading-section="danger-zone">
          <SkeletonBlock className="h-5 w-24" />
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 space-y-2">
              <SkeletonBlock className="h-4 w-24" />
              <SkeletonBlock className="h-3 w-64 max-w-full" />
            </div>
            <SkeletonBlock className="h-control-sm w-24 shrink-0 rounded-control" />
          </div>
        </section>
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

export function ApiKeyAuthoringSkeleton({ route }: { route: "api-key-new" | "api-key-edit" }) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-loading-layout={route} aria-busy="true">
      <div className="shrink-0 px-4 pt-2 pb-5 md:px-6">
        <div className="mx-auto w-full max-w-6xl">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <SkeletonBlock className="h-1.5 w-4 rounded-full" />
              <SkeletonBlock className="h-1.5 w-1.5 rounded-full" />
              <SkeletonBlock className="h-1.5 w-1.5 rounded-full" />
              <SkeletonBlock className="h-1.5 w-1.5 rounded-full" />
            </div>
            <SkeletonBlock className="h-3 w-20" />
          </div>
          <div className="mt-5 grid grid-cols-4 gap-4 border-b border-border-default pb-2">
            {API_KEY_STEP_IDS.map((id) => (
              <SkeletonBlock key={id} className="mx-auto h-4 w-full max-w-24" />
            ))}
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 md:px-6">
        <div className="mx-auto grid w-full max-w-6xl gap-8 pb-8 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0">
            <SkeletonBlock className="h-7 w-52" />
            <SkeletonBlock className="mt-2 h-4 w-full max-w-md" />
            <section className="mt-5 rounded-lg border border-border-default bg-surface-raised p-5">
              <SkeletonBlock className="h-5 w-36" />
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <SkeletonBlock className="h-4 w-20" />
                  <SkeletonBlock className="h-10 w-full rounded-lg" />
                </div>
                <div className="space-y-2">
                  <SkeletonBlock className="h-4 w-24" />
                  <SkeletonBlock className="h-10 w-full rounded-lg" />
                </div>
                <div className="space-y-2">
                  <SkeletonBlock className="h-4 w-28" />
                  <SkeletonBlock className="h-10 w-full rounded-lg" />
                </div>
              </div>
            </section>
          </div>

          <aside className="lg:sticky lg:top-4" data-loading-summary-rail>
            <div className="rounded-lg border border-border-default bg-surface-raised p-5">
              <SkeletonBlock className="h-5 w-36" />
              <div className="mt-3 divide-y divide-border-subtle">
                {API_KEY_SUMMARY_ROW_IDS.map((id) => (
                  <div key={id} className="flex items-start gap-2.5 py-2.5">
                    <SkeletonBlock className="size-4 shrink-0" />
                    <SkeletonBlock className="h-4 w-24" />
                    <SkeletonBlock className="ml-auto h-4 w-24" />
                  </div>
                ))}
              </div>
              <SkeletonBlock className="mt-4 h-14 w-full rounded-lg" />
            </div>
          </aside>
        </div>
      </div>

      <div
        className="shrink-0 border-t border-border-default bg-surface-raised px-4 py-4 md:px-6"
        data-loading-action-bar
      >
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3">
          <SkeletonBlock className="h-10 w-24 rounded-[10px]" />
          <SkeletonBlock className="h-10 w-24 rounded-[10px]" />
        </div>
      </div>
    </div>
  );
}
