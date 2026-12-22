"use client";

import type {
  CustomerLedger,
  EarnCorePositionSummary,
  EarnCoreStrategy,
} from "@sdp/types/earn-core";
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
import { customerFigures, useCustomerStats } from "./customer-summary";
import { CustomerTotalsBlock, CustomerTotalsWithoutCustomers } from "./customer-totals";
import {
  type CustomerDollarTotal,
  type CustomerView,
  customerPortfolio,
} from "./earn-customers-data";
import { CustomersByStrategy } from "./earn-customers-strategies";
import { CustomersByWallet, useCustomerWalletList } from "./earn-customers-wallets";
import { useEarnStrategies, useEarnWalletPositionSummary } from "./earn-data";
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
  portfolio,
  strategies,
}: {
  summary: EarnCorePositionSummary;
  portfolio: ReturnType<typeof customerPortfolio>;
  strategies: readonly EarnCoreStrategy[] | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const held = heldReading(portfolio.held, t, locale);
  const figures = useMemo(
    () =>
      customerFigures(
        summary,
        new Set(portfolio.wallets.map((wallet) => wallet.address)),
        strategies,
        locale,
        portfolio.hasIncompleteWallets
      ),
    [summary, portfolio, strategies, locale]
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
          value: portfolio.walletCount.toLocaleString(locale),
          hint: t("DashboardMarkets.customers.customerWalletsHint"),
        },
        {
          id: "positions",
          label: t("DashboardMarkets.customers.openPositions"),
          value: portfolio.positionCount.toLocaleString(locale),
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

/** No wallet in this view: the first step under Active while the project has no customer. */
function CustomersEmptyView({
  view,
  history,
  integrationHref,
}: {
  view: CustomerView;
  history: readonly CustomerLedger[];
  integrationHref: string;
}) {
  const t = useTranslations();
  return (
    <>
      {view === "active" && !history.length ? (
        <CustomersEmpty integrationHref={integrationHref} />
      ) : (
        <ListEmptyState message={t("DashboardMarkets.customers.emptyView")} />
      )}
      {history.length ? (
        <CustomerTotalsBlock positions={history} />
      ) : (
        <CustomerTotalsWithoutCustomers />
      )}
    </>
  );
}

interface CustomersPortfolioProps {
  summary: EarnCorePositionSummary | undefined;
  strategies: readonly EarnCoreStrategy[] | undefined;
  detailsLoading: boolean;
  selectedId: string | null;
  onToggle: (id: string | null) => void;
  onRetry: () => void;
  integrationHref: string;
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
}: CustomersPortfolioProps) {
  const t = useTranslations();
  const walletHeading = useRef<HTMLSpanElement>(null);
  const filter = useDashboardSearchParam("customers");
  const address = useDashboardSearchParam("customer");
  const view = filter === "closed" || filter === "all" ? filter : "active";
  const portfolio = useMemo(() => summary && customerPortfolio(summary, view), [summary, view]);
  const wallets = useCustomerWalletList(portfolio?.wallets ?? [], portfolio?.strategies ?? []);

  if (!summary || !portfolio) {
    return (
      <RecordLoadError
        description={t("DashboardMarkets.customers.readFailedLine")}
        onRetry={onRetry}
        title={t("DashboardMarkets.customers.readFailed")}
      />
    );
  }
  if (address)
    return (
      <CustomerDetail key={address} address={address} summary={summary} definitions={strategies} />
    );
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
  const history = summary.customerHistory?.positions ?? [];
  if (!portfolio.walletCount && !portfolio.hasIncompleteWallets)
    return (
      <>
        {picker}
        <CustomersEmptyView history={history} integrationHref={integrationHref} view={view} />
      </>
    );

  return (
    <>
      {picker}
      <CustomerReadings summary={summary} portfolio={portfolio} strategies={strategies} />
      {portfolio.hasIncompleteWallets ? (
        <Callout variant="warning">{t("DashboardMarkets.customers.incompleteWallets")}</Callout>
      ) : null}
      <CustomerTotalsBlock positions={history} />
      <CustomersByStrategy
        definitions={strategies}
        detailsLoading={detailsLoading}
        onShowAll={(strategyId) => {
          wallets.showAll(strategyId);
          walletHeading.current?.focus();
        }}
        onToggle={onToggle}
        rows={portfolio.strategies}
        selectedId={selectedId}
      />
      <RecordBlock
        title={
          <span className="scroll-mt-24" ref={walletHeading} tabIndex={-1}>
            {t("DashboardMarkets.customers.byWallet")}
          </span>
        }
      >
        <CustomersByWallet list={wallets} />
      </RecordBlock>
    </>
  );
}

/** View of the project's external-wallet holdings, grouped from one summary. */
export function EmbeddedYieldDashboard({ integrationHref }: { integrationHref: string }) {
  const t = useTranslations();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { mutate } = useSWRConfig();
  const project = useProjectId();
  const address = useDashboardSearchParam("customer");
  const { strategies, isLoading: detailsLoading, error: strategyError } = useEarnStrategies();
  const { summary, error, isInitialLoading, readAt, refresh } = useEarnWalletPositionSummary({
    detailsVisible: selectedId !== null,
  });

  if (isInitialLoading) return <EmbeddedYieldPortfolioSkeleton />;

  return (
    <DashboardWorkspaceOverviewPanel>
      <TabRowReadStamp
        label={t("DashboardMarkets.customers.refresh")}
        onRefresh={async () => {
          await Promise.all([
            refresh(),
            mutate((key) => earnQueryKeys.isCustomerTotals(key, project)),
            address && mutate((key) => earnQueryKeys.isCustomerOperations(key, project, address)),
          ]);
        }}
        readAt={readAt}
      />
      <RecordStack>
        {summary && error ? (
          <div role="status">
            <Callout variant="warning">{t("DashboardMarkets.customers.refreshFailed")}</Callout>
          </div>
        ) : null}
        <CustomersPortfolio
          detailsLoading={detailsLoading}
          integrationHref={integrationHref}
          onRetry={() => void refresh()}
          onToggle={(id) => setSelectedId((current) => (current === id ? null : id))}
          selectedId={selectedId}
          strategies={strategyError ? undefined : strategies}
          summary={summary}
        />
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
