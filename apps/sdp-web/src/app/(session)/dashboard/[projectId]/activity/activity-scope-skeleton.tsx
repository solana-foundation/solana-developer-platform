import { SkeletonBlock } from "@sdp/ui/skeleton-block";

/** Reserve the segmented control above the Activity toolbar while the route loads. */
export function ActivityScopeSkeleton() {
  return (
    <div data-loading-activity-scope>
      <SkeletonBlock className="h-7 w-64 max-w-full rounded-control" />
    </div>
  );
}
