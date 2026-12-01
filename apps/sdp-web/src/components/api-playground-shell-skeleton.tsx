import { SkeletonBlock } from "@sdp/ui/skeleton-block";

/**
 * The API playground while it loads: grey blocks where `ApiPlaygroundLayout` puts its parts,
 * with the same spacing and rules. The endpoint line beside Run, then the request beside the
 * response, each a heading row over its content. The blocks stand for areas, not for the text
 * in them, and the two large ones take the lighter fill the dashboard's other area placeholders
 * do; the pulse tone is for line-sized blocks. Keep the spacing in step with the layout, or the
 * playground moves when it arrives.
 */
export function ApiPlaygroundShellSkeleton() {
  return (
    <div className="w-full pb-12" aria-busy="true" data-loading-layout="api-playground">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
        <SkeletonBlock className="h-12 rounded-control" />
        <SkeletonBlock className="h-11 w-21 self-center rounded-control max-sm:w-full" />
      </div>

      <div className="mt-6 grid border-t border-border-default pt-8 lg:grid-cols-2">
        <div className="min-w-0 pb-8 md:pb-10 lg:border-r lg:border-border-default lg:pr-10 lg:pb-0">
          <SkeletonBlock className="h-9 w-40 max-w-full" />
          <SkeletonBlock className="mt-3 h-40 bg-fill-subtle md:mt-6" />
        </div>
        <div className="min-w-0 border-t border-border-default pt-8 md:pt-10 lg:border-t-0 lg:pt-0 lg:pl-10">
          <SkeletonBlock className="h-9 w-40 max-w-full" />
          <SkeletonBlock className="mt-3 h-80 bg-fill-subtle md:mt-6" />
        </div>
      </div>
    </div>
  );
}
