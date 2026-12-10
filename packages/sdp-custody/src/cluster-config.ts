import { currentClusterScope } from "@sdp/rpc/scope";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";

export function custodyClusterConfig() {
  return CUSTODY_CLUSTER_CONFIG[currentClusterScope().cluster];
}
