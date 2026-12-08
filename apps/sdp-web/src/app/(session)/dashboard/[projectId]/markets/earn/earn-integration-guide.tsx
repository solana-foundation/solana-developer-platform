"use client";

import {
  addDecimalAmounts,
  decimalStringFromNumber,
  multiplyDecimalAmounts,
} from "@sdp/payments/decimal";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { SDP_GITHUB_REPO_URL } from "@sdp/types/site";
import { Button } from "@sdp/ui/button";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { Select, SelectItem } from "@sdp/ui/select";
import { CopyButton } from "@solana/design-system/copy-button";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EarnIntegrationGuideSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { RecordBlock, RecordLine, RecordStack } from "@/components/refresh-record";
import { CodeBlock } from "@/components/ui/code-block";
import { useDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { DASHBOARD_SIDE_NAV_HREFS } from "@/lib/dashboard-navigation-loading";
import { formatDateTime } from "@/lib/date-format";
import { resolveDocsUrl } from "@/lib/docs-url";
import { useCopy } from "@/lib/use-copy";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { useEarnStrategies } from "./earn-data";
import {
  type EarnProviderAccess,
  type EarnVaultDepositAvailability,
  earnVaultDepositAvailability,
} from "./earn-deposit-availability";
import {
  type EarnDepositAvailabilityLabels,
  earnDepositAvailabilityLabel,
  earnProviderLabel,
  earnStrategyLiquidityLabel,
  formatProviderAmount,
  formatProviderApy,
} from "./earn-format";
import { earnIntegrationSnippet } from "./earn-integration-snippets";
import { earnStrategyAsset, earnStrategyRateValue } from "./earn-strategy";

const GUIDE_PATH = "guides/embedded-yield";
const EXAMPLE_APP_URL = `${SDP_GITHUB_REPO_URL}/tree/main/examples/embedded-yield-bank`;

const AVAILABILITY_HINTS = {
  available: "DashboardMarkets.treasury.deposit",
  cluster_unavailable: "DashboardMarkets.embeddedYield.unavailableClusterDescription",
  strategy_unavailable: "DashboardMarkets.embeddedYield.unavailableStrategyDescription",
  environment_unavailable: "DashboardMarkets.embeddedYield.unavailableEnvironmentDescription",
  region_unavailable: "DashboardMarkets.embeddedYield.unavailableRegionDescription",
  access_unavailable: "DashboardMarkets.embeddedYield.unavailableAccessDescription",
  provider_not_configured: "DashboardMarkets.embeddedYield.unavailableNotConfiguredDescription",
  provider_disabled: "DashboardMarkets.embeddedYield.unavailableStrategyDescription",
  production_only: "DashboardMarkets.embeddedYield.unavailableEnvironmentProductionDescription",
} satisfies EarnDepositAvailabilityLabels;

const CODE_TABS = [
  {
    value: "prepare-earn-deposit",
    labelKey: "DashboardMarkets.embeddedYield.guideDepositNavigation",
  },
  {
    value: "list-earn-core-positions",
    labelKey: "DashboardMarkets.embeddedYield.guidePortfolioNavigation",
  },
  {
    value: "prepare-earn-withdrawal",
    labelKey: "DashboardMarkets.embeddedYield.guideWithdrawNavigation",
  },
] as const satisfies readonly {
  value: Parameters<typeof earnIntegrationSnippet>[0];
  labelKey: MessageKey;
}[];

const SAMPLE_DEPOSIT = "1000";
const PREVIEW_DAYS = 30;

type StrategyOption = {
  availability: EarnVaultDepositAvailability;
  strategy: EarnCoreStrategy;
};

/** The Embed tab uses the project's shelf and the public examples from the Embedded Yield docs. */
export function EarnIntegrationGuide({
  apiBaseUrl,
  hasActiveApiKey,
  providerAccess,
  strategyId,
}: {
  apiBaseUrl: string | null;
  hasActiveApiKey: boolean | null;
  providerAccess: EarnProviderAccess | null;
  strategyId: string | null;
}) {
  const { strategies, error, isLoading } = useEarnStrategies();
  if (isLoading) return <EarnIntegrationGuideSkeleton />;

  return (
    <DashboardWorkspaceOverviewPanel>
      <div className="@container">
        <RecordStack>
          {hasActiveApiKey === false ? <ApiKeyNotice /> : null}
          <EmbedCatalogue
            apiBaseUrl={apiBaseUrl}
            key={strategyId}
            providerAccess={providerAccess}
            readFailed={Boolean(error && !strategies)}
            strategies={strategies ?? []}
            strategyId={strategyId}
          />
        </RecordStack>
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

function ApiKeyNotice() {
  const { dashboardAccess } = useDashboardWorkspace();
  const t = useTranslations();
  const href = useProjectHref();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-5">
      <p className="text-body text-secondary">
        {t("DashboardMarkets.embeddedYield.embedNoApiKey")}
      </p>
      {dashboardAccess.capabilities.canManageApiKeys ? (
        <Button asChild size="sm" variant="outline">
          <Link href={href(`${DASHBOARD_SIDE_NAV_HREFS.apiKeys}/new`)}>
            {t("DashboardMarkets.embeddedYield.embedCreateApiKey")}
          </Link>
        </Button>
      ) : null}
    </div>
  );
}

function EmbedCatalogue({
  apiBaseUrl,
  providerAccess,
  readFailed,
  strategies,
  strategyId,
}: {
  apiBaseUrl: string | null;
  providerAccess: EarnProviderAccess | null;
  readFailed: boolean;
  strategies: readonly EarnCoreStrategy[];
  strategyId: string | null;
}) {
  const { dashboardAccess, sdpEnvironment } = useDashboardWorkspace();
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  const [pickedId, setPickedId] = useState<string | null>(null);
  if (strategies.length === 0) {
    return (
      <ListEmptyState
        description={t(
          readFailed
            ? "DashboardMarkets.embeddedYield.catalogueErrorDescription"
            : "DashboardMarkets.embeddedYield.catalogueEmptyDescription"
        )}
        message={t(
          readFailed
            ? "DashboardMarkets.embeddedYield.catalogueErrorTitle"
            : "DashboardMarkets.embeddedYield.catalogueEmptyTitle"
        )}
      />
    );
  }

  const options = strategies
    .map((strategy) => ({
      strategy,
      availability: earnVaultDepositAvailability(strategy, sdpEnvironment, providerAccess),
    }))
    .sort(
      (a, b) =>
        Number(b.availability === "available") - Number(a.availability === "available") ||
        a.strategy.name.localeCompare(b.strategy.name, locale)
    );
  const requestedId = pickedId ?? strategyId;
  const selected = requestedId
    ? options.find(({ strategy }) => strategy.id === requestedId)
    : options[0];
  const guideUrl = resolveDocsUrl(GUIDE_PATH);

  return (
    <>
      <StrategyPicker onPick={setPickedId} options={options} selected={selected} />
      {selected ? (
        <StrategyReference
          apiBaseUrl={apiBaseUrl}
          guideUrl={guideUrl}
          strategy={selected.strategy}
        />
      ) : null}
      <DeveloperHandoff
        guideUrl={guideUrl}
        inviteHref={
          dashboardAccess.capabilities.canManageOrgSettings
            ? href(`${DASHBOARD_SIDE_NAV_HREFS.settings}?tab=members`)
            : undefined
        }
        options={options}
        selectedId={selected?.strategy.id}
      />
    </>
  );
}

function StrategyPicker({
  onPick,
  options,
  selected,
}: {
  onPick: (id: string | null) => void;
  options: StrategyOption[];
  selected: StrategyOption | undefined;
}) {
  const t = useTranslations();
  return (
    <div className="grid gap-6 @3xl:grid-cols-2 @3xl:gap-x-12">
      <RecordBlock title={t("DashboardMarkets.embeddedYield.strategy")}>
        <Select
          ariaLabel={t("DashboardMarkets.embeddedYield.selectTitle")}
          onValueChange={onPick}
          placeholder={t("DashboardMarkets.embeddedYield.selectTitle")}
          value={selected?.strategy.id ?? null}
        >
          {options.map(({ strategy }) => (
            <SelectItem key={strategy.id} value={strategy.id}>
              {strategy.name}
            </SelectItem>
          ))}
        </Select>
        <StrategyHint option={selected} />
      </RecordBlock>
      {selected ? (
        <RecordBlock title={t("DashboardMarkets.embeddedYield.strategyId")}>
          <fieldset className="min-w-0">
            <legend className="sr-only">{t("DashboardMarkets.embeddedYield.strategyId")}</legend>
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 break-all text-body text-primary">
                {selected.strategy.id}
              </span>
              <CopyButton
                copiedLabel={t("Shared.SharedComponents.copied")}
                key={selected.strategy.id}
                size="md"
                value={selected.strategy.id}
                variant="icon"
              />
            </div>
          </fieldset>
        </RecordBlock>
      ) : null}
    </div>
  );
}

function StrategyReference({
  apiBaseUrl,
  guideUrl,
  strategy,
}: {
  apiBaseUrl: string | null;
  guideUrl: string;
  strategy: EarnCoreStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const rate = earnStrategyRateValue(strategy);
  const apy = formatProviderApy(rate, locale);

  return (
    <div className="grid gap-10 @3xl:grid-cols-2 @3xl:gap-x-12 [&>*]:min-w-0">
      <div className="flex flex-col gap-10 @3xl:border-r @3xl:border-border-subtle @3xl:pr-12">
        <StrategyTerms apy={apy} strategy={strategy} />
        <ExamplePreview apy={apy} rate={rate} strategy={strategy} />
      </div>
      <div className="flex flex-col gap-10">
        <IntegrationCode apiBaseUrl={apiBaseUrl} guideUrl={guideUrl} strategy={strategy} />
        <RecordBlock title={t("DashboardMarkets.embeddedYield.embedResponsibilities")}>
          <dl>
            <RecordLine label={t("DashboardMarkets.embeddedYield.embedBackend")}>
              {t("DashboardMarkets.embeddedYield.embedBackendDescription")}
            </RecordLine>
            <RecordLine label={t("DashboardMarkets.embeddedYield.embedApp")}>
              {t("DashboardMarkets.embeddedYield.embedAppDescription")}
            </RecordLine>
            <RecordLine label={t("DashboardMarkets.embeddedYield.embedSdp")}>
              {t("DashboardMarkets.embeddedYield.embedSdpDescription")}
            </RecordLine>
          </dl>
        </RecordBlock>
      </div>
    </div>
  );
}

function StrategyHint({ option }: { option: StrategyOption | undefined }) {
  const t = useTranslations();
  if (option?.availability === "available") return null;
  return (
    <p className="text-meta text-secondary">
      {option
        ? earnDepositAvailabilityLabel(option.availability, AVAILABILITY_HINTS, option.strategy, t)
        : t("DashboardMarkets.embeddedYield.unknownStrategyDescription")}
    </p>
  );
}

function StrategyTerms({ apy, strategy }: { apy: string; strategy: EarnCoreStrategy }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const timestamp = formatDateTime(locale, timeZone, strategy.rate?.observedAt);
  return (
    <RecordBlock title={t("DashboardMarkets.embeddedYield.terms")}>
      <dl>
        <RecordLine label={t("DashboardMarkets.embeddedYield.apy")}>
          {apy}
          <span className="text-meta text-tertiary">
            {timestamp
              ? t("DashboardEarn.core.rateObserved", { timestamp })
              : t("DashboardEarn.core.rateObservationUnknown")}
          </span>
        </RecordLine>
        <RecordLine label={t("DashboardMarkets.embeddedYield.liquidity")}>
          {earnStrategyLiquidityLabel(strategy, t) ??
            t("DashboardMarkets.embeddedYield.valueUnavailable")}
        </RecordLine>
        <RecordLine label={t("DashboardMarkets.embeddedYield.embedSource")}>
          {earnProviderLabel(strategy.provider)}
        </RecordLine>
      </dl>
    </RecordBlock>
  );
}

function estimatePreviewEarnings(rate: string | undefined, apy: string): string | undefined {
  if (rate === undefined || apy === "—") return undefined;
  // Convert APY to a dimensionless 30-day rate, then multiply the sample amount exactly.
  const periodRate = Math.expm1((Math.log1p(Number(rate)) * PREVIEW_DAYS) / 365);
  const decimalRate = decimalStringFromNumber(Number(periodRate.toFixed(12)));
  return multiplyDecimalAmounts(SAMPLE_DEPOSIT, decimalRate);
}

function ExamplePreview({
  apy,
  rate,
  strategy,
}: {
  apy: string;
  rate: string | undefined;
  strategy: EarnCoreStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const [afterDeposit, setAfterDeposit] = useState(false);
  const asset = earnStrategyAsset(strategy);
  const earnings = estimatePreviewEarnings(rate, apy);
  const balance =
    earnings === undefined ? SAMPLE_DEPOSIT : addDecimalAmounts(SAMPLE_DEPOSIT, earnings);
  const annualRate =
    apy === "—"
      ? t("DashboardMarkets.embeddedYield.valueUnavailable")
      : t("DashboardMarkets.embeddedYield.apyFact", { apy });
  const switcher = (
    <SegmentedControl
      ariaLabel={t("DashboardMarkets.embeddedYield.embedExample")}
      options={[
        { value: "before", label: t("DashboardMarkets.embeddedYield.embedBefore") },
        { value: "after", label: t("DashboardMarkets.embeddedYield.embedAfter") },
      ]}
      value={afterDeposit ? "after" : "before"}
      onChange={(value) => setAfterDeposit(value === "after")}
    />
  );

  return (
    <RecordBlock aside={switcher} title={t("DashboardMarkets.embeddedYield.embedExample")}>
      <div className="flex justify-center rounded-card bg-fill-subtle p-4 @md:p-6">
        <div className="flex w-full max-w-sm flex-col gap-4 rounded-card border border-border-subtle bg-surface-raised p-5">
          <p className="text-body font-medium text-primary">
            {asset
              ? t("DashboardMarkets.embeddedYield.embedEarnOn", { asset: asset.symbol })
              : t("DashboardMarkets.embeddedYield.embedSavings")}
          </p>
          <div className="flex flex-col gap-1">
            <p className="text-meta text-secondary">
              {t(
                afterDeposit
                  ? "DashboardMarkets.embeddedYield.embedSampleBalance"
                  : "DashboardMarkets.embeddedYield.embedRate"
              )}
            </p>
            <p className="text-2xl font-medium text-primary tabular-nums">
              {afterDeposit
                ? formatProviderAmount(balance, locale, asset?.symbol, 2, 2, "halfExpand")
                : annualRate}
            </p>
            {afterDeposit ? (
              <p className="text-meta text-secondary tabular-nums">
                {earnings === undefined
                  ? t("DashboardMarkets.embeddedYield.embedEarningsUnavailable")
                  : t("DashboardMarkets.embeddedYield.embedEstimatedEarnings", {
                      apy,
                      earnings: formatProviderAmount(
                        earnings,
                        locale,
                        asset?.symbol,
                        2,
                        2,
                        "halfExpand"
                      ),
                    })}
              </p>
            ) : (
              <p className="text-meta text-secondary">
                {t("DashboardMarkets.embeddedYield.embedRateMoves")}
              </p>
            )}
          </div>
          <p className="text-meta text-secondary">
            {t("DashboardMarkets.embeddedYield.embedPoweredBy", {
              provider: earnProviderLabel(strategy.provider),
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled size="sm" type="button">
              {t(
                afterDeposit
                  ? "DashboardMarkets.embeddedYield.embedAddMore"
                  : "DashboardMarkets.embeddedYield.embedStart"
              )}
            </Button>
            {afterDeposit ? (
              <Button disabled size="sm" type="button" variant="outline">
                {t("DashboardMarkets.treasury.withdraw")}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </RecordBlock>
  );
}

function IntegrationCode({
  apiBaseUrl,
  guideUrl,
  strategy,
}: {
  apiBaseUrl: string | null;
  guideUrl: string;
  strategy: EarnCoreStrategy;
}) {
  const [tab, setTab] = useState<(typeof CODE_TABS)[number]>(CODE_TABS[0]);
  const t = useTranslations();
  const linkArrow = (
    <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 text-tertiary" strokeWidth={1.5} />
  );

  return (
    <RecordBlock title={t("DashboardMarkets.embeddedYield.embedCode")}>
      <p className="text-body text-secondary">
        {t("DashboardMarkets.embeddedYield.embedCodeHint")}
      </p>
      <SegmentedControl
        ariaLabel={t("DashboardMarkets.embeddedYield.embedCode")}
        className="w-full @2xl:w-fit"
        options={CODE_TABS.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
        value={tab.value}
        onChange={(value) => {
          const selected = CODE_TABS.find((option) => option.value === value);
          if (selected) setTab(selected);
        }}
      />
      <CodeBlock
        code={earnIntegrationSnippet(tab.value, strategy, apiBaseUrl ?? undefined)}
        key={tab.value}
        language="typescript"
        title={t(tab.labelKey)}
      />
      <div className="flex flex-wrap gap-2">
        <Button asChild iconRight={linkArrow} size="sm" variant="outline">
          <a href={guideUrl} rel="noreferrer" target="_blank">
            {t("DashboardMarkets.embeddedYield.embedReadDocs")}
          </a>
        </Button>
        <Button asChild iconRight={linkArrow} size="sm" variant="outline">
          <a href={EXAMPLE_APP_URL} rel="noreferrer" target="_blank">
            {t("DashboardMarkets.embeddedYield.embedOpenExample")}
          </a>
        </Button>
      </div>
    </RecordBlock>
  );
}

function DeveloperHandoff({
  guideUrl,
  inviteHref,
  options,
  selectedId,
}: {
  guideUrl: string;
  inviteHref?: string;
  options: StrategyOption[];
  selectedId: string | undefined;
}) {
  const t = useTranslations();
  const { copy, copied, value } = useCopy();
  const [pickedIds, setPickedIds] = useState<ReadonlySet<string>>(
    () => new Set(selectedId ? [selectedId] : [])
  );
  const [copyError, setCopyError] = useState(false);
  const picked = options.map(({ strategy }) => strategy).filter(({ id }) => pickedIds.has(id));
  const strategyLines = picked.map(({ id, name }) => `${name} (strategyId: ${id})`);
  const message = [
    ...strategyLines,
    guideUrl,
    t("DashboardMarkets.embeddedYield.embedApiKeyInstruction"),
  ].join("\n");
  const allPicked = picked.length === options.length;
  const didCopy = copied && value === message;

  async function copyMessage() {
    setCopyError(false);
    try {
      await copy(message);
    } catch {
      setCopyError(true);
    }
  }

  return (
    <RecordBlock
      className="border-t border-border-subtle pt-8"
      title={t("DashboardMarkets.embeddedYield.embedDeveloper")}
    >
      <p className="text-body text-secondary">
        {t("DashboardMarkets.embeddedYield.embedDeveloperPick")}{" "}
        {inviteHref ? (
          <Link className="text-primary underline underline-offset-2" href={inviteHref}>
            {t("DashboardMarkets.embeddedYield.embedInviteDeveloper")}
          </Link>
        ) : null}
      </p>
      <div className="grid gap-6 @3xl:grid-cols-2 @3xl:gap-x-12 [&>*]:min-w-0">
        <fieldset>
          <legend className="sr-only">
            {t("DashboardMarkets.embeddedYield.embedDeveloperPick")}
          </legend>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-border-subtle py-2 text-meta text-secondary">
            <input
              checked={allPicked}
              className="size-4 shrink-0 accent-primary"
              onChange={() =>
                setPickedIds(new Set(allPicked ? [] : options.map(({ strategy }) => strategy.id)))
              }
              ref={(input) => {
                if (input) input.indeterminate = !allPicked && picked.length > 0;
              }}
              type="checkbox"
            />
            <span className="flex-1">{t("DashboardMarkets.embeddedYield.embedAllStrategies")}</span>
            <span className="tabular-nums">
              {t("DashboardMarkets.embeddedYield.embedCheckedCount", {
                checked: picked.length,
                total: options.length,
              })}
            </span>
          </label>
          {options.map(({ strategy: { id, name } }) => (
            <label
              className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-border-subtle py-2 text-body text-primary last:border-b-0"
              key={id}
            >
              <input
                checked={pickedIds.has(id)}
                className="size-4 shrink-0 accent-primary"
                onChange={(event) => {
                  const { checked } = event.currentTarget;
                  setPickedIds((previous) => {
                    const next = new Set(previous);
                    if (checked) next.add(id);
                    else next.delete(id);
                    return next;
                  });
                }}
                type="checkbox"
              />
              <span className="min-w-0 break-words">{name}</span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-col gap-3 self-start rounded-card bg-fill-subtle p-4 @md:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-meta text-secondary">
              {t("DashboardMarkets.embeddedYield.embedMessage")}
            </h3>
            <Button
              disabled={picked.length === 0}
              iconLeft={didCopy ? <Check /> : <Copy />}
              onClick={() => void copyMessage()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t(
                didCopy
                  ? "Shared.SharedComponents.copied"
                  : "DashboardMarkets.embeddedYield.embedCopyMessage"
              )}
            </Button>
          </div>
          <p className="whitespace-pre-line text-body text-secondary [overflow-wrap:anywhere]">
            {picked.length > 0 ? message : t("DashboardMarkets.embeddedYield.embedEmptyMessage")}
          </p>
          {copyError ? (
            <p className="text-meta text-error" role="alert">
              {t("DashboardMarkets.embeddedYield.embedCopyError")}
            </p>
          ) : null}
        </div>
      </div>
    </RecordBlock>
  );
}
