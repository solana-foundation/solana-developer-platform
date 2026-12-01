"use client";

import { useMemo } from "react";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { ApiPlaygroundShell } from "@/components/api-playground-shell";
import { ApiPlaygroundShellSkeleton } from "@/components/api-playground-shell-skeleton";
import { useTranslations } from "@/i18n/provider";
import { useWallets } from "./use-wallets";
import type { WalletListEntry } from "./wallet-list-schema";
import {
  buildWalletsPlaygroundEndpointConfigs,
  type WalletsPlaygroundWalletView,
} from "./wallets-playground-config";

interface WalletsPlaygroundProps {
  apiBaseUrl?: string | null;
  connectedProviders: KnownCustodyProvider[];
  configsError: string | null;
}

/** A failed list read names no wallet: the examples show placeholders beside the error. */
const NO_WALLETS_READ: WalletListEntry[] = [];

function toPlaygroundWallet(wallet: WalletListEntry): WalletsPlaygroundWalletView {
  return {
    walletId: wallet.walletId,
    label: wallet.label,
    provider: wallet.provider ?? null,
    publicKey: wallet.publicKey,
  };
}

export function WalletsPlayground(props: WalletsPlaygroundProps) {
  const listed = useWallets();
  switch (listed.status) {
    case "loading":
      return (
        <div aria-busy="true" className="contents">
          <ApiPlaygroundShellSkeleton />
        </div>
      );
    case "error":
      return (
        <WalletsPlaygroundShell
          {...props}
          wallets={NO_WALLETS_READ}
          walletsError={listed.error.message}
        />
      );
    case "ready":
      return <WalletsPlaygroundShell {...props} wallets={listed.data} walletsError={null} />;
    default:
      return listed satisfies never;
  }
}

function WalletsPlaygroundShell({
  apiBaseUrl,
  connectedProviders,
  configsError,
  wallets,
  walletsError,
}: WalletsPlaygroundProps & {
  wallets: WalletListEntry[];
  walletsError: string | null;
}) {
  const t = useTranslations();
  const endpoints = useMemo(
    () =>
      buildWalletsPlaygroundEndpointConfigs({
        connectedProviders,
        wallets: wallets.map(toPlaygroundWallet),
        t,
      }),
    [connectedProviders, t, wallets]
  );

  return (
    <div className="contents">
      <ApiPlaygroundShell
        productName={t("DashboardCustody.wallets")}
        endpoints={endpoints}
        defaultEndpointId="list-wallets"
        apiBaseUrl={apiBaseUrl}
        leftMessages={[
          ...(configsError ? [{ text: configsError, tone: "critical" as const }] : []),
          ...(walletsError ? [{ text: walletsError, tone: "critical" as const }] : []),
        ]}
      />
    </div>
  );
}
