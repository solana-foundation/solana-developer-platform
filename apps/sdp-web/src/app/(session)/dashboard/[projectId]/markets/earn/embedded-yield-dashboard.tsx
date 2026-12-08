"use client";

import type { EarnCorePositionSummary } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { InfoHint } from "@sdp/ui/info-hint";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { useMemo, useRef, useState } from "react";
import { EmbeddedYieldPortfolioSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { DashboardTabLink } from "@/components/dashboard-tab-link";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { TabRowReadStamp } from "@/components/read-stamp";
import { RecordBlock, RecordStack } from "@/components/refresh-record";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { buildCustomersPortfolio } from "./earn-customers-data";
import { CustomersByStrategy } from "./earn-customers-strategies";
import { CustomersByWallet, CustomerValue } from "./earn-customers-wallets";
import { useEarnStrategies, useEarnWalletPositionSummary } from "./earn-data";
import { CUSTOMER_READINGS } from "./embedded-yield-layout";

function CustomerReadings({
  summary,
  heldValue,
  hasNonDollarAssets,
}: {
  summary: EarnCorePositionSummary;
  heldValue: string | undefined;
  hasNonDollarAssets: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const readings = [
    {
      id: "wallets",
      label: t("DashboardMarkets.customers.customerWallets"),
      hint: t("DashboardMarkets.customers.customerWalletsHint"),
      value: count.format(summary.walletCount),
    },
    {
      id: "positions",
      label: t("DashboardMarkets.customers.openPositions"),
      value: count.format(summary.positionCount),
    },
    {
      id: "held",
      label: t("DashboardMarkets.customers.heldForCustomers"),
      hint: t(
        hasNonDollarAssets
          ? "DashboardMarkets.customers.nonDollarHint"
          : "DashboardMarkets.customers.heldHint"
      ),
      value:
        heldValue === undefined ? (
          <span className="text-body">
            <CustomerValue locale={locale} />
          </span>
        ) : (
          <CustomerValue locale={locale} value={heldValue} />
        ),
    },
  ];

  return (
    <dl className={CUSTOMER_READINGS}>
      {readings.map((reading) => (
        <div className="min-w-0 space-y-2" key={reading.id}>
          <dt className="flex min-h-5 items-center gap-1.5 text-meta text-secondary">
            {reading.label}
            {reading.hint ? <InfoHint text={reading.hint} /> : null}
          </dt>
          <dd className="min-h-7 text-xl font-medium text-primary tabular-nums @lg:text-2xl">
            {reading.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Read-only view of the project's external-wallet holdings, grouped from one summary. */
export function EmbeddedYieldDashboard({ integrationHref }: { integrationHref: string }) {
  const t = useTranslations();
  const { sdpEnvironment } = useDashboardWorkspace();
  const href = useProjectHref();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [walletJump, setWalletJump] = useState<{ strategyId: string; version: number }>();
  const walletHeading = useRef<HTMLSpanElement>(null);
  const { strategies, isLoading: detailsLoading } = useEarnStrategies();
  const { summary, error, isInitialLoading, readAt, refresh } = useEarnWalletPositionSummary({
    detailsVisible: selectedId !== null,
  });
  const portfolio = useMemo(() => summary && buildCustomersPortfolio(summary), [summary]);

  if (isInitialLoading) return <EmbeddedYieldPortfolioSkeleton />;

  return (
    <DashboardWorkspaceOverviewPanel>
      <TabRowReadStamp
        label={t("DashboardMarkets.customers.refresh")}
        onRefresh={refresh}
        readAt={readAt}
      />
      <RecordStack>
        {summary && error ? (
          <div role="status">
            <Callout variant="warning">{t("DashboardMarkets.customers.refreshFailed")}</Callout>
          </div>
        ) : null}
        {!summary || !portfolio ? (
          <ListEmptyState
            message={t("DashboardMarkets.customers.readFailed")}
            description={t("DashboardMarkets.customers.tryRefresh")}
          />
        ) : summary.positionCount === 0 ? (
          <ListEmptyState
            action={
              <Button asChild>
                <DashboardTabLink href={href(integrationHref)}>
                  {t("DashboardMarkets.customers.openEmbed")}
                </DashboardTabLink>
              </Button>
            }
            message={t(
              sdpEnvironment === "sandbox"
                ? "DashboardMarkets.customers.emptySandbox"
                : "DashboardMarkets.customers.empty"
            )}
          />
        ) : (
          <>
            <CustomerReadings
              hasNonDollarAssets={portfolio.hasNonDollarAssets}
              heldValue={portfolio.heldValue}
              summary={summary}
            />
            {portfolio.hasIncompleteWallets ? (
              <Callout variant="warning">
                {t("DashboardMarkets.customers.incompleteWallets")}
              </Callout>
            ) : null}
            <CustomersByStrategy
              definitions={strategies}
              detailsLoading={detailsLoading}
              onShowAll={(strategyId) => {
                setWalletJump((current) => ({ strategyId, version: (current?.version ?? 0) + 1 }));
                walletHeading.current?.focus();
              }}
              onToggle={(id) => setSelectedId((current) => (current === id ? null : id))}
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
                key={walletJump?.version}
                strategies={portfolio.strategies}
                wallets={portfolio.wallets}
              />
            </RecordBlock>
          </>
        )}
      </RecordStack>
    </DashboardWorkspaceOverviewPanel>
  );
}
