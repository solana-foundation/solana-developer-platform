"use client";

import { useMemo } from "react";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { type ApiPlaygroundMessage, ApiPlaygroundShell } from "@/components/api-playground-shell";
import { ApiPlaygroundShellSkeleton } from "@/components/api-playground-shell-skeleton";
import { useRefreshFailedSentence } from "@/components/dashboard-read-status";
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

/** What the Playground says about the wallet list its examples are built from. */
type WalletsListState =
  | { kind: "current" }
  | { kind: "unread"; message: string }
  | { kind: "refresh_failed"; readAt: number };

const LIST_CURRENT: WalletsListState = { kind: "current" };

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
          listState={{ kind: "unread", message: listed.error.message }}
        />
      );
    case "ready":
      return (
        <WalletsPlaygroundShell
          {...props}
          wallets={listed.data}
          listState={
            listed.refreshError ? { kind: "refresh_failed", readAt: listed.readAt } : LIST_CURRENT
          }
        />
      );
    default:
      return listed satisfies never;
  }
}

function WalletsPlaygroundShell({
  apiBaseUrl,
  connectedProviders,
  configsError,
  wallets,
  listState,
}: WalletsPlaygroundProps & {
  wallets: WalletListEntry[];
  listState: WalletsListState;
}) {
  const t = useTranslations();
  const refreshFailedSentence = useRefreshFailedSentence();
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
          ...listStateMessages(listState, refreshFailedSentence),
        ]}
      />
    </div>
  );
}

function listStateMessages(
  listState: WalletsListState,
  refreshFailedSentence: (readAt: number) => string
): ApiPlaygroundMessage[] {
  switch (listState.kind) {
    case "current":
      return [];
    case "unread":
      return [{ text: listState.message, tone: "critical" }];
    case "refresh_failed":
      return [{ text: refreshFailedSentence(listState.readAt), tone: "neutral" }];
    default:
      return listState satisfies never;
  }
}
