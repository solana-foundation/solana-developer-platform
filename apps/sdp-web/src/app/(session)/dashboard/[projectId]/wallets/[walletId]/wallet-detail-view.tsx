"use client";

import { Suspense, useMemo } from "react";
import { ProviderPolicyCallout } from "@/app/(session)/dashboard/[projectId]/wallets/provider-policy-callout";
import { WalletFavoriteStar } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-favorite-button";
import { WalletProviderMark } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-provider-mark";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { useDashboardTab, useDashboardUrlState } from "@/lib/dashboard-url-state";
import { useLiveWalletBalances } from "./use-live-wallet-balances";
import { WalletActivityTab } from "./wallet-activity-tab";
import type {
  IssuedTokensByMint,
  WalletBalancesResult,
  WalletPageView,
  WalletTab,
} from "./wallet-detail.shared";
import { WalletOverviewTab } from "./wallet-overview-tab";
import { WalletSettingsTab } from "./wallet-settings-tab";

function TabSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-hidden="true">
      <div className="h-16 animate-pulse rounded-card bg-fill-subtle" />
      <div className="h-40 animate-pulse rounded-card bg-fill-subtle" />
    </div>
  );
}

/**
 * One wallet's page, as the design lays it out: its name beside the provider's mark with the
 * star that pins it, then Overview, Activity and Settings in the header's tabs (`?tab=`).
 */
export function WalletDetailView({
  wallet,
  balancesPromise: serverBalancesPromise,
  issuedTokensPromise,
  issuanceEnabled,
}: {
  wallet: WalletPageView;
  balancesPromise: Promise<WalletBalancesResult>;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
  issuanceEnabled: boolean;
}) {
  const requested = useDashboardTab();
  // The server's read, then each change the chain watcher pushes (or a 30 s poll without one).
  const {
    balancesPromise,
    state: balanceWatch,
    refreshFailed,
  } = useLiveWalletBalances(wallet.walletId, serverBalancesPromise);
  const { replaceSearchParams } = useDashboardUrlState();
  const tab: WalletTab =
    requested === "activity" || requested === "settings" ? requested : "overview";

  // Stable elements, so the shell's header is set once per wallet rather than every render.
  const mark = useMemo(
    () => <WalletProviderMark provider={wallet.provider} size="page" />,
    [wallet.provider]
  );
  const actions = useMemo(
    () => (
      <WalletFavoriteStar
        favorite={{
          walletId: wallet.walletId,
          name: wallet.name,
          provider: wallet.provider,
        }}
      />
    ),
    [wallet.walletId, wallet.name, wallet.provider]
  );

  return (
    <DashboardWorkspaceOverviewPanel data-wallet-detail={tab} data-balance-watch={balanceWatch}>
      <DashboardPageTitle title={wallet.name} mark={mark} actions={actions} />
      <ProviderPolicyCallout
        check={wallet.signingMode === "approval_required" ? undefined : wallet.providerPolicy}
        provider={wallet.provider}
        scope="wallet"
        className="mb-4"
      />
      <Suspense fallback={<TabSkeleton />}>
        {tab === "overview" ? (
          <WalletOverviewTab
            wallet={wallet}
            balancesPromise={balancesPromise}
            balanceRefreshFailed={refreshFailed}
            issuedTokensPromise={issuedTokensPromise}
            issuanceEnabled={issuanceEnabled}
            onViewAllActivity={() => replaceSearchParams({ tab: "activity" })}
          />
        ) : null}
        {tab === "activity" ? (
          <WalletActivityTab
            key={wallet.walletId}
            walletId={wallet.walletId}
            custodyWalletId={wallet.custodyWalletId}
            balancesPromise={balancesPromise}
            issuedTokensPromise={issuedTokensPromise}
          />
        ) : null}
        {tab === "settings" ? <WalletSettingsTab wallet={wallet} /> : null}
      </Suspense>
    </DashboardWorkspaceOverviewPanel>
  );
}
