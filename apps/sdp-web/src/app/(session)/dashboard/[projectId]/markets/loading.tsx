import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";
import { MarketsOverviewSkeleton } from "./markets-route-skeletons";

/** Follows the release channel alone, a plain env read, so it never waits on flags. */
export default function MarketsLoading() {
  return (
    <MarketsOverviewSkeleton
      earn={isModuleInDeploymentReleaseChannel("earn")}
      dvp={isModuleInDeploymentReleaseChannel("dvp")}
    />
  );
}
