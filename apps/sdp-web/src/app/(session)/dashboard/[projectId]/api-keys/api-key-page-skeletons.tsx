import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";

const API_KEY_ROW_IDS = [
  "api-key-row-1",
  "api-key-row-2",
  "api-key-row-3",
  "api-key-row-4",
  "api-key-row-5",
];

const API_KEY_ROLE_ROW_IDS = ["api-key-role-1", "api-key-role-2", "api-key-role-3"];

const API_KEY_WALLET_ROW_IDS = ["api-key-wallet-scope-1", "api-key-wallet-scope-2"];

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

const API_KEY_DETAIL_ROW_IDS = [
  "api-key-detail-row-1",
  "api-key-detail-row-2",
  "api-key-detail-row-3",
  "api-key-detail-row-4",
];

export function ApiKeyDetailSkeleton() {
  return (
    <DashboardWorkspaceOverviewPanel
      className="flex flex-col pt-1 md:pt-1"
      data-loading-layout="api-key-detail"
      aria-busy="true"
    >
      <div className="flex min-w-0 flex-col gap-8">
        <section className="flex flex-col gap-3.5" data-loading-section="details">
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
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

function ApiKeyChoiceGroupSkeleton({ rowIds }: { rowIds: readonly string[] }) {
  return (
    <div className="overflow-hidden rounded-card border border-border-default bg-surface-tile">
      {rowIds.map((id) => (
        <div
          key={id}
          className="flex items-center gap-4 border-b border-border-subtle px-5 py-4 last:border-b-0"
        >
          <SkeletonBlock className="size-5 shrink-0 rounded-full" />
          <SkeletonBlock className="h-4 w-28" />
          <SkeletonBlock className="ml-auto h-4 w-36" />
        </div>
      ))}
    </div>
  );
}

export function ApiKeyAuthoringSkeleton() {
  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      data-loading-layout="api-key-new"
      aria-busy="true"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-9 pb-10 md:px-6">
        <div className="mx-auto flex w-full max-w-flow flex-col gap-10">
          <div className="space-y-2">
            <SkeletonBlock className="h-4 w-14" />
            <SkeletonBlock className="h-12 w-full rounded-lg" />
          </div>
          <div className="space-y-3">
            <SkeletonBlock className="h-4 w-20" />
            <ApiKeyChoiceGroupSkeleton rowIds={API_KEY_ROLE_ROW_IDS} />
          </div>
          <div className="space-y-3">
            <SkeletonBlock className="h-4 w-20" />
            <ApiKeyChoiceGroupSkeleton rowIds={API_KEY_WALLET_ROW_IDS} />
          </div>
          <div className="space-y-3">
            <SkeletonBlock className="h-4 w-20" />
            <SkeletonBlock className="h-12 w-64 rounded-lg" />
          </div>
        </div>
      </div>

      <div
        className="shrink-0 border-t border-border-subtle bg-surface px-4 py-4 md:px-6"
        data-loading-action-bar
      >
        <div className="mx-auto flex w-full max-w-flow items-center justify-end gap-4">
          <SkeletonBlock className="h-10 w-20 rounded-[10px]" />
          <SkeletonBlock className="h-10 w-24 rounded-[10px]" />
        </div>
      </div>
    </div>
  );
}
