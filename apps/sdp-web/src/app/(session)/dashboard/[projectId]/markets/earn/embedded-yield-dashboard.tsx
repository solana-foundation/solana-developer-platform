"use client";

import type { EarnCoreStrategy, EarnCustomerView } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { ScopePicker } from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import { EmbeddedYieldPortfolioSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { RecordLoadError } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { TabRowReadStamp } from "@/components/read-stamp";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { replaceDashboardSearchParams, useDashboardSearchParam } from "@/lib/dashboard-url-state";
import { useProjectHref, useProjectId } from "@/lib/use-dashboard-project";
import { CustomerDetail } from "./customer-detail";
import { customerViewFigures, useCustomerStats } from "./customer-summary";
import { CustomerTotalsBlock, CustomerTotalsWithoutCustomers } from "./customer-totals";
import {
  type CustomerDollarTotal,
  type CustomerStrategyRow,
  customerStrategyRows,
  dollarTotal,
  liveStrategiesInView,
} from "./earn-customers-data";
import { CustomersByStrategy } from "./earn-customers-strategies";
import {
  CustomersByWallet,
  useCustomerWalletList,
  useCustomerWalletRead,
} from "./earn-customers-wallets";
import {
  type EarnCustomersSummary,
  earnWalletSummaryRefreshInterval,
  useEarnStrategies,
  useEarnWalletPositionSummary,
} from "./earn-data";
import { formatUsd } from "./earn-format";
import { EarnSummary } from "./earn-page-blocks";
import { earnQueryKeys } from "./earn-query-key";

interface CustomerReading {
  label: string;
  value: string;
  /** What the figure leaves out, or why it is withheld, behind an (i). */
  hint?: string;
}

/**
 * Wallet holdings as the dollar total reads: a sum that leaves other currencies out says so
 * behind its (i), as a wallet's total says what it excludes (`UnpricedHoldingsHint`).
 */
function heldReading(
  held: CustomerDollarTotal,
  t: ReturnType<typeof useTranslations>,
  locale: string
): CustomerReading {
  const label = t("DashboardMarkets.customers.walletHoldings");
  switch (held.status) {
    case "read":
      return {
        label,
        value: formatUsd(held.value, locale),
        hint: t(
          held.leavesOut
            ? "DashboardMarkets.customers.heldExcludesHint"
            : "DashboardMarkets.customers.walletHoldingsHint"
        ),
      };
    case "unread":
      return {
        label,
        value: t("DashboardMarkets.customers.couldNotRead"),
        hint: t("DashboardMarkets.customers.heldHint"),
      };
    case "none":
      return {
        label,
        value: formatUsd(undefined, locale),
        hint: t("DashboardMarkets.customers.nonDollarHint"),
      };
    default: {
      const exhaustive: never = held;
      throw new Error(`Unhandled dollar total: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function CustomerReadings({
  summary,
  view,
  strategies,
}: {
  summary: EarnCustomersSummary;
  view: EarnCustomerView;
  strategies: readonly EarnCoreStrategy[] | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const held = heldReading(
    liveStrategiesInView(view) ? dollarTotal(summary.totalsByToken) : dollarTotal([]),
    t,
    locale
  );
  const figures = useMemo(
    () => customerViewFigures(summary, view, strategies, locale),
    [summary, view, strategies, locale]
  );
  const stats = useCustomerStats(figures);
  return (
    <EarnSummary
      label={held.label}
      figure={held.value}
      hint={held.hint}
      stats={[
        ...stats,
        {
          id: "wallets",
          label: t("DashboardMarkets.customers.customerWallets"),
          value: summary.customerTotals[view].walletCount.toLocaleString(locale),
          hint: t("DashboardMarkets.customers.customerWalletsHint"),
        },
        {
          id: "positions",
          label: t("DashboardMarkets.customers.openPositions"),
          value: (liveStrategiesInView(view) ? summary.positionCount : 0).toLocaleString(locale),
        },
      ]}
    />
  );
}

/** No customer positions yet: the first step, worded for the project's environment. */
function CustomersEmpty({ integrationHref }: { integrationHref: string }) {
  const t = useTranslations();
  const { sdpEnvironment } = useDashboardWorkspace();
  const href = useProjectHref();
  const sandbox = sdpEnvironment === "sandbox";
  return (
    <ListEmptyState
      action={
        <Button asChild>
          <DashboardTabLink href={href(integrationHref)}>
            {t("DashboardMarkets.customers.openEmbed")}
          </DashboardTabLink>
        </Button>
      }
      description={t(
        sandbox
          ? "DashboardMarkets.customers.emptySandboxLine"
          : "DashboardMarkets.customers.emptyLine"
      )}
      message={t(
        sandbox ? "DashboardMarkets.customers.emptySandbox" : "DashboardMarkets.customers.empty"
      )}
    />
  );
}

function depositMints(summary: EarnCustomersSummary) {
  return summary.customerTotals.all.deposits.map((amount) => amount.tokenMint);
}

/** No wallet in this view: the first step under Active while the project has no customer. */
function CustomersEmptyView({
  view,
  summary,
  integrationHref,
}: {
  view: EarnCustomerView;
  summary: EarnCustomersSummary;
  integrationHref: string;
}) {
  const t = useTranslations();
  const hasCustomers = summary.customerTotals.all.walletCount > 0;
  return (
    <>
      {view === "active" && !hasCustomers ? (
        <CustomersEmpty integrationHref={integrationHref} />
      ) : (
        <ListEmptyState message={t("DashboardMarkets.customers.emptyView")} />
      )}
      {hasCustomers ? (
        <CustomerTotalsBlock tokenMints={depositMints(summary)} />
      ) : (
        <CustomerTotalsWithoutCustomers />
      )}
    </>
  );
}

interface CustomersPortfolioProps {
  summary: EarnCustomersSummary | undefined;
  strategies: readonly EarnCoreStrategy[] | undefined;
  detailsLoading: boolean;
  selectedId: string | null;
  onToggle: (id: string | null) => void;
  onRetry: () => void;
  integrationHref: string;
  refreshInterval: number;
  view: EarnCustomerView;
  rows: readonly CustomerStrategyRow[] | undefined;
  wallets: ReturnType<typeof useCustomerWalletList>;
  walletRead: ReturnType<typeof useCustomerWalletRead>;
}

/**
 * What Customers holds under its read stamp: the readings, then the holdings by strategy and by
 * wallet; the failure while nothing was read, and the first step while nothing is held.
 */
function CustomersPortfolio({
  summary,
  strategies,
  detailsLoading,
  selectedId,
  onToggle,
  onRetry,
  integrationHref,
  refreshInterval,
  view,
  rows,
  wallets,
  walletRead,
}: CustomersPortfolioProps) {
  const t = useTranslations();
  const walletHeading = useRef<HTMLSpanElement>(null);
  const address = useDashboardSearchParam("customer");

  if (address)
    return (
      <CustomerDetail
        key={address}
        address={address}
        definitions={strategies}
        refreshInterval={refreshInterval}
      />
    );
  if (!summary || !rows) {
    return (
      <RecordLoadError
        description={t("DashboardMarkets.customers.readFailedLine")}
        onRetry={onRetry}
        title={t("DashboardMarkets.customers.readFailed")}
      />
    );
  }
  const picker = (
    <ScopePicker
      label={t("DashboardMarkets.customers.walletStatus")}
      value={view}
      options={[
        { id: "active", label: t("DashboardMarkets.customers.active") },
        { id: "closed", label: t("DashboardMarkets.customers.closed") },
        { id: "all", label: t("DashboardMarkets.customers.all") },
      ]}
      onChange={(next) => {
        onToggle(null);
        wallets.showAll();
        replaceDashboardSearchParams({ customers: next === "active" ? null : next });
      }}
    />
  );
  if (summary.customerTotals[view].walletCount === 0)
    return (
      <>
        {picker}
        <CustomersEmptyView integrationHref={integrationHref} summary={summary} view={view} />
      </>
    );

  return (
    <>
      {picker}
      <CustomerReadings summary={summary} strategies={strategies} view={view} />
      {summary.unavailablePositionCount > 0 ? (
        <Callout variant="warning">{t("DashboardMarkets.customers.incompleteWallets")}</Callout>
      ) : null}
      <CustomerTotalsBlock tokenMints={depositMints(summary)} />
      <CustomersByStrategy
        definitions={strategies}
        detailsLoading={detailsLoading}
        onShowAll={(strategyId) => {
          wallets.showAll(strategyId);
          walletHeading.current?.focus();
        }}
        onToggle={onToggle}
        rows={rows}
        selectedId={selectedId}
        view={view}
      />
      <RecordBlock
        title={
          <span className="scroll-mt-24" ref={walletHeading} tabIndex={-1}>
            {t("DashboardMarkets.customers.byWallet")}
          </span>
        }
      >
        <CustomersByWallet customers={walletRead} list={wallets} strategies={rows} />
      </RecordBlock>
    </>
  );
}

export function EmbeddedYieldDashboard({ integrationHref }: { integrationHref: string }) {
  const t = useTranslations();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { mutate } = useSWRConfig();
  const project = useProjectId();
  const address = useDashboardSearchParam("customer");
  const { strategies, isLoading: detailsLoading, error: strategyError } = useEarnStrategies();
  const detailsVisible = selectedId !== null;
  const { summary, error, isInitialLoading, readAt, refresh } = useEarnWalletPositionSummary({
    detailsVisible,
  });
  const filter = useDashboardSearchParam("customers");
  const view = filter === "closed" || filter === "all" ? filter : "active";
  const rows = useMemo(() => summary && customerStrategyRows(summary, view), [summary, view]);
  const wallets = useCustomerWalletList(view);
  const refreshInterval = earnWalletSummaryRefreshInterval(detailsVisible);
  const walletsListed =
    !address &&
    (summary === undefined ? error === undefined : summary.customerTotals[view].walletCount > 0);
  const walletRead = useCustomerWalletRead(wallets, rows, {
    refreshInterval: earnWalletSummaryRefreshInterval(false),
    enabled: walletsListed,
  });

  if (isInitialLoading && !address) return <EmbeddedYieldPortfolioSkeleton />;

  return (
    <DashboardWorkspaceOverviewPanel>
      <TabRowReadStamp
        label={t("DashboardMarkets.customers.refresh")}
        onRefresh={async () => {
          await Promise.all([
            refresh(),
            mutate((key) => earnQueryKeys.isCustomerTotals(key, project)),
            mutate((key) => earnQueryKeys.isCustomers(key, project)),
            address && mutate((key) => earnQueryKeys.isCustomerOperations(key, project, address)),
          ]);
        }}
        readAt={readAt}
      />
      <RecordStack>
        {summary &&
        (error || (walletRead.customers && walletRead.isCurrent && walletRead.error)) ? (
          <div role="status">
            <Callout variant="warning">{t("DashboardMarkets.customers.refreshFailed")}</Callout>
          </div>
        ) : null}
        <CustomersPortfolio
          detailsLoading={detailsLoading}
          integrationHref={integrationHref}
          onRetry={() => void refresh()}
          onToggle={(id) => setSelectedId((current) => (current === id ? null : id))}
          refreshInterval={refreshInterval}
          rows={rows}
          selectedId={selectedId}
          strategies={strategyError ? undefined : strategies}
          summary={summary}
          view={view}
          walletRead={walletRead}
          wallets={wallets}
        />
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
