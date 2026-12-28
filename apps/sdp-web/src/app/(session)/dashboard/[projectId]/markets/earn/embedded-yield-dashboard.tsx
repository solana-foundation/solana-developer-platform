"use client";

import type { EarnCoreStrategy, EarnCustomerView } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { useMemo, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { ScopePicker } from "@/app/(session)/dashboard/[projectId]/activity/activity-scope";
import { CustomersSummarySkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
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

type CustomersSummaryRead =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "read"; summary: EarnCustomersSummary; rows: readonly CustomerStrategyRow[] };

function customersSummaryRead(
  summary: EarnCustomersSummary | undefined,
  rows: readonly CustomerStrategyRow[] | undefined,
  failed: boolean
): CustomersSummaryRead {
  if (summary && rows) return { status: "read", summary, rows };
  return { status: failed ? "failed" : "loading" };
}

function CustomersSummary({
  read,
  strategies,
  detailsLoading,
  selectedId,
  view,
  onRetry,
  onShowAll,
  onToggle,
}: {
  read: CustomersSummaryRead;
  strategies: readonly EarnCoreStrategy[] | undefined;
  detailsLoading: boolean;
  selectedId: string | null;
  view: EarnCustomerView;
  onRetry: () => void;
  onShowAll: (strategy: CustomerStrategyRow) => void;
  onToggle: (id: string | null) => void;
}) {
  const t = useTranslations();
  switch (read.status) {
    case "loading":
      return <CustomersSummarySkeleton />;
    case "failed":
      return (
        <RecordLoadError
          description={t("DashboardMarkets.customers.readFailedLine")}
          onRetry={onRetry}
          title={t("DashboardMarkets.customers.readFailed")}
        />
      );
    case "read": {
      const { summary, rows } = read;
      return (
        <>
          <CustomerReadings summary={summary} strategies={strategies} view={view} />
          {summary.unavailablePositionCount > 0 ? (
            <Callout variant="warning">{t("DashboardMarkets.customers.incompleteWallets")}</Callout>
          ) : null}
          <CustomerTotalsBlock tokenMints={depositMints(summary)} />
          <CustomersByStrategy
            definitions={strategies}
            detailsLoading={detailsLoading}
            onShowAll={onShowAll}
            onToggle={onToggle}
            rows={rows}
            selectedId={selectedId}
            view={view}
          />
        </>
      );
    }
    default: {
      const exhaustive: never = read;
      throw new Error(`Unhandled customers summary read: ${JSON.stringify(exhaustive)}`);
    }
  }
}

interface CustomersPortfolioProps {
  strategies: readonly EarnCoreStrategy[] | undefined;
  detailsLoading: boolean;
  selectedId: string | null;
  onToggle: (id: string | null) => void;
  integrationHref: string;
  view: EarnCustomerView;
  wallets: ReturnType<typeof useCustomerWalletList>;
}

/**
 * What Customers holds under its read stamp. The wallets and the summary are separate reads, so
 * either shows while the other loads or fails.
 */
function CustomersPortfolio({
  strategies,
  detailsLoading,
  selectedId,
  onToggle,
  integrationHref,
  view,
  wallets,
}: CustomersPortfolioProps) {
  const t = useTranslations();
  const walletHeading = useRef<HTMLSpanElement>(null);
  const { mutate } = useSWRConfig();
  const project = useProjectId();
  const { summary, error, readAt, refresh } = useEarnWalletPositionSummary();
  const rows = useMemo(() => summary && customerStrategyRows(summary, view), [summary, view]);
  const walletRead = useCustomerWalletRead(wallets);
  const stamp = (
    <TabRowReadStamp
      label={t("DashboardMarkets.customers.refresh")}
      onRefresh={async () => {
        await Promise.all([
          refresh(),
          mutate((key) => earnQueryKeys.isCustomerTotals(key, project)),
          mutate((key) => earnQueryKeys.isCustomers(key, project)),
        ]);
      }}
      readAt={readAt}
    />
  );
  const refreshFailed =
    (summary && error) || (walletRead.isCurrent && walletRead.error) ? (
      <div role="status">
        <Callout variant="warning">{t("DashboardMarkets.customers.refreshFailed")}</Callout>
      </div>
    ) : null;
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
        wallets.showAll(null);
        replaceDashboardSearchParams({ customers: next === "active" ? null : next });
      }}
    />
  );
  if (summary?.customerTotals[view].walletCount === 0)
    return (
      <>
        {stamp}
        {refreshFailed}
        {picker}
        <CustomersEmptyView integrationHref={integrationHref} summary={summary} view={view} />
      </>
    );

  return (
    <>
      {stamp}
      {refreshFailed}
      {picker}
      <CustomersSummary
        detailsLoading={detailsLoading}
        onRetry={() => void refresh()}
        onShowAll={(strategy) => {
          wallets.showAll(strategy);
          walletHeading.current?.focus();
        }}
        onToggle={onToggle}
        read={customersSummaryRead(summary, rows, error !== undefined)}
        selectedId={selectedId}
        strategies={strategies}
        view={view}
      />
      <RecordBlock
        title={
          <span className="scroll-mt-24" ref={walletHeading} tabIndex={-1}>
            {t("DashboardMarkets.customers.byWallet")}
          </span>
        }
      >
        <CustomersByWallet customers={walletRead} list={wallets} strategies={rows ?? []} />
      </RecordBlock>
    </>
  );
}

export function EmbeddedYieldDashboard({ integrationHref }: { integrationHref: string }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const address = useDashboardSearchParam("customer");
  const { strategies, isLoading: detailsLoading, error: strategyError } = useEarnStrategies();
  const definitions = strategyError ? undefined : strategies;
  const filter = useDashboardSearchParam("customers");
  const view = filter === "closed" || filter === "all" ? filter : "active";
  const wallets = useCustomerWalletList(view);

  return (
    <DashboardWorkspaceOverviewPanel>
      <RecordStack>
        {address ? (
          <CustomerDetail key={address} address={address} definitions={definitions} />
        ) : (
          <CustomersPortfolio
            detailsLoading={detailsLoading}
            integrationHref={integrationHref}
            onToggle={(id) => setSelectedId((current) => (current === id ? null : id))}
            selectedId={selectedId}
            strategies={definitions}
            view={view}
            wallets={wallets}
          />
        )}
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
