"use client";

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useTranslations } from "@/i18n/provider";
import { useSolanaCluster } from "@/lib/use-solana-cluster";

type Translate = ReturnType<typeof useTranslations>;

function environmentLabel(environment: SdpEnvironment, t: Translate): string {
  switch (environment) {
    case "production":
      return t("DashboardCustody.production");
    case "sandbox":
      return t("DashboardCustody.sandbox");
    default: {
      const unknownEnvironment: never = environment;
      throw new Error(`Unknown SDP environment: ${String(unknownEnvironment)}`);
    }
  }
}

function networkLabel(cluster: SolanaCluster, t: Translate): string {
  switch (cluster) {
    case "mainnet-beta":
      return t("DashboardCustody.apiKeyNetworkMainnet");
    case "devnet":
      return t("DashboardCustody.apiKeyNetworkDevnet");
    default: {
      const unknownCluster: never = cluster;
      throw new Error(`Unknown Solana cluster: ${String(unknownCluster)}`);
    }
  }
}

export function NewApiKeySubline() {
  const t = useTranslations();
  const { sdpEnvironment } = useDashboardWorkspace();
  const cluster = useSolanaCluster();
  return t("DashboardCustody.apiKeyNewSubline", {
    environment: environmentLabel(sdpEnvironment, t),
    network: networkLabel(cluster, t),
  });
}
