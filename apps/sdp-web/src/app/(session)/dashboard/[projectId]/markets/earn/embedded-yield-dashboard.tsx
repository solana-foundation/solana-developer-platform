"use client";

import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { InfoHint } from "@sdp/ui/info-hint";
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
import { useProjectHref } from "@/lib/use-dashboard-project";
import { CustomerDetail } from "./customer-detail";
import { type CustomerDollarTotal, customerPortfolio } from "./earn-customers-data";
import { CustomersByStrategy } from "./earn-customers-strategies";
import { CustomersByWallet } from "./earn-customers-wallets";
import { useEarnStrategies, useEarnWalletPositionSummary } from "./earn-data";
import { formatUsd } from "./earn-format";
import { CUSTOMER_READINGS } from "./embedded-yield-layout";

interface CustomerReading {
  id: string;
  label: string;
  value: string;
  /** What the figure leaves out, or why it is withheld, behind an (i). */
  hint?: string;
  quiet?: boolean;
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
        id: "held",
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
        id: "held",
        label,
        value: t("DashboardMarkets.customers.couldNotRead"),
        hint: t("DashboardMarkets.customers.heldHint"),
        quiet: true,
      };
    case "none":
      return {
        id: "held",
        label,
        value: formatUsd(undefined, locale),
        hint: t("DashboardMarkets.customers.nonDollarHint"),
        quiet: true,
      };
    default: {
      const exhaustive: never = held;
      throw new Error(`Unhandled dollar total: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * The design's lead readings: a 13px label over its 24px figure. A total that is withheld reads
 * `Could not read` in the quiet ink, with an (i) on why.
 */
function CustomerReadings({
  summary,
  held,
}: {
  summary: EarnCorePositionSummary;
  held: CustomerDollarTotal;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const readings: CustomerReading[] = [
    {
      id: "wallets",
      label: t("DashboardMarkets.customers.customerWallets"),
      value: count.format(summary.walletCount),
      hint: t("DashboardMarkets.customers.customerWalletsHint"),
    },
    {
      id: "positions",
      label: t("DashboardMarkets.customers.openPositions"),
      value: count.format(summary.positionCount),
    },
    heldReading(held, t, locale),
  ];

  return (
    <dl className={CUSTOMER_READINGS}>
      {readings.map((reading) => (
        <div className="flex min-w-0 flex-col gap-1" key={reading.id}>
          <dt className="flex min-h-4 items-center gap-1 text-meta text-secondary">
            {reading.label}
            {reading.hint ? <InfoHint text={reading.hint} /> : null}
          </dt>
          <dd
            className={cn(
              "text-heading font-normal tabular-nums",
              reading.quiet ? "text-tertiary" : "text-primary"
            )}
          >
            {reading.value}
          </dd>
        </div>
      ))}
    </dl>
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
  const [walletJump, setWalletJump] = useState<{ strategyId: string; version: number }>();
  const walletHeading = useRef<HTMLSpanElement>(null);
  const filter = useDashboardSearchParam("customers");
  const address = useDashboardSearchParam("customer");
  const view = filter === "closed" || filter === "all" ? filter : "active";
  const portfolio = useMemo(() => summary && customerPortfolio(summary, view), [summary, view]);

  if (!summary || !portfolio) {
    return (
      <RecordLoadError
        description={t("DashboardMarkets.customers.readFailedLine")}
        onRetry={onRetry}
        title={t("DashboardMarkets.customers.readFailed")}
      />
    );
  }
  if (address) return <CustomerDetail key={address} address={address} summary={summary} />;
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
        setWalletJump(undefined);
        replaceDashboardSearchParams({ customers: next === "active" ? null : next });
      }}
    />
  );
  if (!portfolio.walletCount && !portfolio.hasIncompleteWallets)
    return (
      <>
        {picker}
        {view === "active" && !summary.customerHistory?.positions.length ? (
          <CustomersEmpty integrationHref={integrationHref} />
        ) : (
          <ListEmptyState message={t("DashboardMarkets.customers.emptyView")} />
        )}
      </>
    );

  return (
    <>
      {picker}
      <CustomerReadings
        held={portfolio.held}
        summary={{
          ...summary,
          walletCount: portfolio.walletCount,
          positionCount: portfolio.positionCount,
        }}
      />
      {portfolio.hasIncompleteWallets ? (
        <Callout variant="warning">{t("DashboardMarkets.customers.incompleteWallets")}</Callout>
      ) : null}
      <CustomersByStrategy
        definitions={strategies}
        detailsLoading={detailsLoading}
        onShowAll={(strategyId) => {
          setWalletJump((current) => ({ strategyId, version: (current?.version ?? 0) + 1 }));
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
        <CustomersByWallet
          defaultStrategyId={walletJump?.strategyId}
          key={view + walletJump?.version}
          strategies={portfolio.strategies}
          wallets={portfolio.wallets}
        />
      </RecordBlock>
    </>
  );
}

/** Read-only view of the project's external-wallet holdings, grouped from one summary. */
export function EmbeddedYieldDashboard({ integrationHref }: { integrationHref: string }) {
  const t = useTranslations();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { mutate } = useSWRConfig();
  const address = useDashboardSearchParam("customer");
  const { strategies, isLoading: detailsLoading } = useEarnStrategies();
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
            address &&
              mutate(
                (key) =>
                  Array.isArray(key) && key[0] === "customer-operations" && key[2] === address
              ),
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
          strategies={strategies}
          summary={summary}
        />
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
