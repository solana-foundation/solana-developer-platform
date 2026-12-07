"use client";

import { useMemo } from "react";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { ApiPlaygroundShell } from "@/components/api-playground-shell";
import { useTranslations } from "@/i18n/provider";
import {
  buildWalletsPlaygroundEndpointConfigs,
  type WalletsPlaygroundWalletView,
} from "./wallets-playground-config";

interface WalletsPlaygroundProps {
  apiBaseUrl?: string | null;
  managedProviders: KnownCustodyProvider[];
  providersError: string | null;
  wallets: WalletsPlaygroundWalletView[];
  walletsError: string | null;
}

export function WalletsPlayground({
  apiBaseUrl,
  managedProviders,
  providersError,
  wallets,
  walletsError,
}: WalletsPlaygroundProps) {
  const t = useTranslations();
  const endpoints = useMemo(
    () => buildWalletsPlaygroundEndpointConfigs({ managedProviders, wallets, t }),
    [managedProviders, t, wallets]
  );

  return (
    <div className="contents">
      <ApiPlaygroundShell
        productName={t("DashboardCustody.wallets")}
        endpoints={endpoints}
        defaultEndpointId="list-wallets"
        apiBaseUrl={apiBaseUrl}
        leftMessages={[
          ...(providersError ? [{ text: providersError, tone: "critical" as const }] : []),
          ...(walletsError ? [{ text: walletsError, tone: "critical" as const }] : []),
        ]}
      />
    </div>
  );
}
