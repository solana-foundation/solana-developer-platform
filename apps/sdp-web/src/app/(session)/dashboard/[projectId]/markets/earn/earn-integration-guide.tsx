"use client";

import {
  addDecimalAmounts,
  decimalStringFromNumber,
  multiplyDecimalAmounts,
} from "@sdp/payments/decimal";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { SDP_RELEASE_CHANNELS } from "@sdp/types/release-channels";
import { SDP_GITHUB_REPO_URL } from "@sdp/types/site";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { Select, SelectItem } from "@sdp/ui/select";
import { CopyButton } from "@solana/design-system/copy-button";
import { ArrowUpRight, Check, Minus } from "lucide-react";
import Link from "next/link";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { EarnIntegrationGuideSkeleton } from "@/app/(session)/dashboard/[projectId]/markets/markets-route-skeletons";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { RecordBlock } from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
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

const SWITCHER_CLASS = "h-control-sm w-fit gap-0.5 bg-surface-tile p-[3px]";
const SWITCHER_OPTION_CLASS = "border border-transparent px-2 py-0 leading-4 tracking-[.01em]";
const BUTTON_CLASS =
  "h-control-md gap-1.5 px-3 text-body font-medium transition-colors duration-160 @2xl:h-control-sm";
const SOLID_BUTTON_CLASS =
  "bg-primary text-on-primary hover:bg-[color-mix(in_oklab,var(--emph-xh)_80%,var(--surface-raised))]";
const STRATEGY_ID_CLASS = "font-sans tracking-[.02em] [font-variant-ligatures:no-contextual]";
const TERMS_HOVER_CLASS =
  "relative isolate duration-160 before:pointer-events-none before:absolute before:-inset-x-3 before:inset-y-0 before:-z-10 before:rounded-control-inner before:transition-colors before:duration-160 hover:border-transparent hover:before:bg-surface-tile [&:has(+*:hover)]:border-transparent";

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

const RESPONSIBILITIES = [
  [
    "DashboardMarkets.embeddedYield.embedBackend",
    "DashboardMarkets.embeddedYield.embedBackendDescription",
  ],
  ["DashboardMarkets.embeddedYield.embedApp", "DashboardMarkets.embeddedYield.embedAppDescription"],
  ["DashboardMarkets.embeddedYield.embedSdp", "DashboardMarkets.embeddedYield.embedSdpDescription"],
] as const satisfies readonly (readonly [MessageKey, MessageKey])[];

const SAMPLE_DEPOSIT = "1000";
const PREVIEW_DAYS = 30;

type StrategyOption = {
  availability: EarnVaultDepositAvailability;
  strategy: EarnCoreStrategy;
};

/** The Embed tab uses the project's shelf and the public examples from the Embedded Yield docs. */
export function EarnIntegrationGuide({
  apiBaseUrl,
  hasEarnApiKey,
  providerAccess,
  strategyId,
}: {
  apiBaseUrl: string | null;
  hasEarnApiKey: boolean | null;
  providerAccess: EarnProviderAccess | null;
  strategyId: string | null;
}) {
  const { strategies, error, isLoading } = useEarnStrategies();
  if (isLoading) return <EarnIntegrationGuideSkeleton />;

  return (
    <DashboardWorkspaceOverviewPanel className="pt-4 md:pt-6 md:pb-18" data-earn-embed="">
      <div className="flex min-w-0 flex-col gap-8">
        {hasEarnApiKey === false ? <ApiKeyNotice /> : null}
        <EmbedCatalogue
          apiBaseUrl={apiBaseUrl}
          key={strategyId}
          providerAccess={providerAccess}
          readFailed={Boolean(error && !strategies)}
          strategies={strategies ?? []}
          strategyId={strategyId}
        />
      </div>
    </DashboardWorkspaceOverviewPanel>
  );
}

function ApiKeyNotice() {
  const { dashboardAccess } = useDashboardWorkspace();
  const t = useTranslations();
  const href = useProjectHref();
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-border-subtle pb-5">
      <p className="max-w-[32em] text-body text-secondary">
        {t("DashboardMarkets.embeddedYield.embedNoApiKey")}
      </p>
      {dashboardAccess.capabilities.canManageApiKeys ? (
        <Button asChild className={cn(BUTTON_CLASS, SOLID_BUTTON_CLASS)} size="sm">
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
  const { dashboardAccess, flags, sdpEnvironment } = useDashboardWorkspace();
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
  const guideUrl = SDP_RELEASE_CHANNELS[flags.releaseChannel].includes("earn")
    ? resolveDocsUrl(GUIDE_PATH)
    : null;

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
  const pickerId = useId();
  const locale = useLocale();
  const hintId = selected?.availability !== "available" ? `${pickerId}-hint` : undefined;
  const strategyIdLabel = t("DashboardMarkets.embeddedYield.strategyId");
  const rateFor = (strategy: EarnCoreStrategy) =>
    formatProviderApy(earnStrategyRateValue(strategy), locale);
  const selectedRate = selected ? rateFor(selected.strategy) : "—";
  return (
    <div className="grid gap-6 @3xl:grid-cols-2 @3xl:gap-x-12 [&>*]:min-w-0">
      <div className="flex flex-col gap-1.5 @3xl:pr-12">
        <label
          className="text-body leading-none font-medium text-secondary select-none"
          htmlFor={pickerId}
        >
          {t("DashboardMarkets.embeddedYield.strategy")}
        </label>
        <Select
          id={pickerId}
          ariaDescribedBy={hintId}
          className="transition-colors duration-160 hover:[&>span:first-child]:border-tertiary focus-visible:[&>span:first-child]:border-primary focus-visible:[&>span:first-child]:shadow-[inset_0_-1px_0_var(--emph-xh)] data-[popup-open]:[&>span:first-child]:shadow-[inset_0_-1px_0_var(--emph-xh)]"
          popupClassName="earn-embed-picker w-[var(--anchor-width)] min-w-36 rounded-card bg-surface-sunken shadow-ring data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 duration-160"
          onValueChange={onPick}
          placeholder={t("DashboardMarkets.embeddedYield.selectTitle")}
          value={selected?.strategy.id ?? null}
          valueLabel={
            selected ? (
              <span className="block truncate">
                {selected.strategy.name}
                {selectedRate !== "—" ? ` · ${selectedRate}` : null}
              </span>
            ) : undefined
          }
        >
          {options.map(({ availability, strategy }) => {
            const rate = rateFor(strategy);
            return (
              <SelectItem
                className="min-h-9 rounded-control px-2.5 text-body transition-colors duration-160 data-[highlighted]:bg-surface-tile [&>span:first-child]:flex-1"
                key={strategy.id}
                value={strategy.id}
              >
                <span className="flex items-baseline gap-4">
                  <span
                    className={cn(
                      "min-w-0 truncate",
                      availability !== "available" && "text-secondary"
                    )}
                  >
                    {strategy.name}
                  </span>
                  {rate !== "—" ? (
                    <span className="ml-auto shrink-0 text-secondary tabular-nums">{rate}</span>
                  ) : null}
                </span>
              </SelectItem>
            );
          })}
        </Select>
        {hintId ? <StrategyHint id={hintId} option={selected} /> : null}
      </div>
      {selected ? (
        <fieldset className="min-w-0">
          <legend className="mb-1.5 text-body leading-none font-medium text-secondary select-none">
            {strategyIdLabel}
          </legend>
          <div className="-mt-1 flex h-9 min-w-0 items-center gap-1.5">
            <span
              className={cn(STRATEGY_ID_CLASS, "min-w-0 truncate text-field text-primary")}
              title={selected.strategy.id}
            >
              {selected.strategy.id}
            </span>
            <CopyButton
              className="rounded-control-inner text-tertiary transition-colors duration-160 hover:bg-transparent hover:text-primary"
              copiedLabel={t("Shared.SharedComponents.copied")}
              key={selected.strategy.id}
              size="md"
              value={selected.strategy.id}
              variant="icon"
            />
          </div>
        </fieldset>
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
  guideUrl: string | null;
  strategy: EarnCoreStrategy;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const rate = earnStrategyRateValue(strategy);
  const apy = formatProviderApy(rate, locale);

  return (
    <div className="grid gap-6 @3xl:grid-cols-2 @3xl:gap-x-12 [&>*]:min-w-0">
      <div className="flex flex-col gap-8 @3xl:border-r @3xl:border-border-subtle @3xl:pr-12">
        <StrategyTerms apy={apy} strategy={strategy} />
        <ExamplePreview apy={apy} rate={rate} strategy={strategy} />
      </div>
      <div className="flex flex-col gap-8">
        <IntegrationCode apiBaseUrl={apiBaseUrl} guideUrl={guideUrl} strategy={strategy} />
        <RecordBlock
          className="gap-6 pt-8"
          title={t("DashboardMarkets.embeddedYield.embedResponsibilities")}
        >
          <dl className="flex flex-col">
            {RESPONSIBILITIES.map(([label, description]) => (
              <div
                className="flex flex-col gap-1 border-b border-border-subtle py-3 first:pt-0 last:border-b-0 last:pb-0"
                key={label}
              >
                <dt className="text-body font-medium text-primary">{t(label)}</dt>
                <dd className="max-w-[32em] text-xs leading-4 tracking-[.01em] text-secondary">
                  {t(description)}
                </dd>
              </div>
            ))}
          </dl>
        </RecordBlock>
      </div>
    </div>
  );
}

function StrategyHint({ id, option }: { id: string; option: StrategyOption | undefined }) {
  const t = useTranslations();
  return (
    <p className="text-xs leading-4 tracking-[.01em] text-tertiary" id={id}>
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
    <RecordBlock className="gap-6 pt-8" title={t("DashboardMarkets.embeddedYield.terms")}>
      <dl>
        <EmbedTerm label={t("DashboardMarkets.embeddedYield.apy")}>
          {apy}
          <span className="text-meta text-tertiary">
            {timestamp
              ? t("DashboardEarn.core.rateObserved", { timestamp })
              : t("DashboardEarn.core.rateObservationUnknown")}
          </span>
        </EmbedTerm>
        <EmbedTerm label={t("DashboardMarkets.embeddedYield.liquidity")}>
          {earnStrategyLiquidityLabel(strategy, t) ??
            t("DashboardMarkets.embeddedYield.valueUnavailable")}
        </EmbedTerm>
        <EmbedTerm label={t("DashboardMarkets.embeddedYield.embedSource")}>
          {earnProviderLabel(strategy.provider)}
        </EmbedTerm>
      </dl>
    </RecordBlock>
  );
}

function EmbedTerm({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div
      className={cn(
        TERMS_HOVER_CLASS,
        "flex flex-col gap-1.5 border-b border-border-subtle py-2.5 last:border-0 @2xl:flex-row @2xl:items-baseline @2xl:justify-between @2xl:gap-4"
      )}
    >
      <dt className="shrink-0 text-meta leading-5 text-secondary">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-body text-primary @2xl:justify-end @2xl:text-right">
        {children}
      </dd>
    </div>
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
      className={SWITCHER_CLASS}
      optionClassName={SWITCHER_OPTION_CLASS}
      options={[
        { value: "before", label: t("DashboardMarkets.embeddedYield.embedBefore") },
        { value: "after", label: t("DashboardMarkets.embeddedYield.embedAfter") },
      ]}
      value={afterDeposit ? "after" : "before"}
      onChange={(value) => setAfterDeposit(value === "after")}
    />
  );

  return (
    <section className="flex min-w-0 flex-col gap-4 pt-8">
      <div className="mb-2">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-subheading font-medium text-primary">
            {t("DashboardMarkets.embeddedYield.embedExample")}
          </h2>
          {switcher}
        </div>
        <p className="max-w-[32em] text-body text-secondary">
          {t("DashboardMarkets.embeddedYield.embedExampleHint")}
        </p>
      </div>
      <div className="flex justify-center rounded-card bg-surface-tile p-4 @md:p-6 dark:bg-surface-sunken">
        <div className="flex w-full max-w-sm flex-col gap-4 rounded-card border border-border-default bg-surface-sunken p-5 dark:bg-surface-tile">
          <p className="flex items-center gap-2 text-body font-medium text-primary">
            {asset ? <TokenMark mint={asset.mint} size="xs" symbol={asset.symbol} /> : null}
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
            <p className="text-2xl leading-8 tracking-[-.01em] text-primary tabular-nums">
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
          {afterDeposit ? null : (
            <p className="text-meta text-secondary">
              {t("DashboardMarkets.embeddedYield.embedPoweredBy", {
                provider: earnProviderLabel(strategy.provider),
              })}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              aria-disabled="true"
              className={cn(BUTTON_CLASS, SOLID_BUTTON_CLASS, "pointer-events-none")}
              size="sm"
              tabIndex={-1}
              type="button"
            >
              {t(
                afterDeposit
                  ? "DashboardMarkets.embeddedYield.embedAddMore"
                  : "DashboardMarkets.embeddedYield.embedStart"
              )}
            </Button>
            {afterDeposit ? (
              <Button
                aria-disabled="true"
                className={cn(BUTTON_CLASS, "pointer-events-none")}
                size="sm"
                tabIndex={-1}
                type="button"
                variant="outline"
              >
                {t("DashboardMarkets.treasury.withdraw")}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

function IntegrationCode({
  apiBaseUrl,
  guideUrl,
  strategy,
}: {
  apiBaseUrl: string | null;
  guideUrl: string | null;
  strategy: EarnCoreStrategy;
}) {
  const [operation, setOperation] = useState<(typeof CODE_TABS)[number]["value"]>(
    CODE_TABS[0].value
  );
  const t = useTranslations();
  const links = [
    { href: guideUrl, label: t("DashboardMarkets.embeddedYield.embedReadDocs") },
    { href: EXAMPLE_APP_URL, label: t("DashboardMarkets.embeddedYield.embedOpenExample") },
  ];

  return (
    <RecordBlock className="gap-6 pt-8" title={t("DashboardMarkets.embeddedYield.embedCode")}>
      <CodeBlock
        className="@3xl:min-h-100"
        code={earnIntegrationSnippet(operation, strategy, apiBaseUrl ?? undefined)}
        controls={
          <SegmentedControl
            ariaLabel={t("DashboardMarkets.embeddedYield.embedCode")}
            className={SWITCHER_CLASS}
            optionClassName={SWITCHER_OPTION_CLASS}
            options={CODE_TABS.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
            value={operation}
            onChange={(value) => {
              const selected = CODE_TABS.find((option) => option.value === value);
              if (selected) setOperation(selected.value);
            }}
          />
        }
      />
      <div className="flex flex-wrap gap-x-6 gap-y-2 border-t border-border-subtle pt-4">
        {links.map(({ href, label }) =>
          href ? (
            <a
              className="inline-flex min-h-6 items-center gap-1 rounded-control text-body font-medium text-secondary outline-none transition-colors duration-160 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              href={href}
              key={href}
              rel="noreferrer"
              target="_blank"
            >
              {label}
              <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" />
            </a>
          ) : null
        )}
      </div>
    </RecordBlock>
  );
}

function HandoffCheckbox({
  children,
  className,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { children: ReactNode }) {
  return (
    <label
      className={cn(
        "group flex min-h-11 cursor-pointer items-center gap-3 border-b border-border-subtle py-2",
        className
      )}
    >
      <input {...props} className="peer sr-only" type="checkbox" />
      <span
        aria-hidden="true"
        className="flex size-4 shrink-0 items-center justify-center rounded-control-inner border border-muted bg-surface-sunken transition-colors duration-160 group-hover:border-tertiary peer-checked:border-primary peer-checked:bg-primary peer-checked:text-on-primary peer-indeterminate:border-primary peer-indeterminate:bg-primary peer-indeterminate:text-on-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-primary peer-checked:[&>svg:first-child]:block peer-indeterminate:[&>svg:last-child]:block"
      >
        <Check className="hidden size-3" strokeWidth={2} />
        <Minus className="hidden size-3" strokeWidth={2} />
      </span>
      {children}
    </label>
  );
}

function DeveloperHandoff({
  guideUrl,
  inviteHref,
  options,
  selectedId,
}: {
  guideUrl: string | null;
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
  const apiKeyInstruction = t("DashboardMarkets.embeddedYield.embedApiKeyInstruction");
  const message = [...strategyLines, ...(guideUrl ? [guideUrl] : []), apiKeyInstruction].join("\n");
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
    <section className="flex min-w-0 flex-col gap-4 border-t border-border-subtle pt-8">
      <div className="mb-2">
        <h2 className="mb-2 text-subheading font-medium text-primary">
          {t("DashboardMarkets.embeddedYield.embedDeveloper")}
        </h2>
        <p className="max-w-[32em] text-body text-secondary">
          {t("DashboardMarkets.embeddedYield.embedDeveloperPick")}{" "}
          {inviteHref ? (
            <Link
              className="text-primary underline underline-offset-2 transition-colors duration-160 hover:text-secondary"
              href={inviteHref}
            >
              {t("DashboardMarkets.embeddedYield.embedInviteDeveloper")}
            </Link>
          ) : null}
        </p>
      </div>
      <div className="grid gap-6 @3xl:grid-cols-2 @3xl:gap-x-12 [&>*]:min-w-0">
        <fieldset>
          <legend className="sr-only">
            {t("DashboardMarkets.embeddedYield.embedDeveloperPick")}
          </legend>
          <HandoffCheckbox
            checked={allPicked}
            className="text-meta tracking-[.01em] text-tertiary"
            onChange={() =>
              setPickedIds(new Set(allPicked ? [] : options.map(({ strategy }) => strategy.id)))
            }
            ref={(input) => {
              if (input) input.indeterminate = !allPicked && picked.length > 0;
            }}
          >
            <span className="flex-1">{t("DashboardMarkets.embeddedYield.embedAllStrategies")}</span>
            <span className="tabular-nums">
              {t("DashboardMarkets.embeddedYield.embedCheckedCount", {
                checked: picked.length,
                total: options.length,
              })}
            </span>
          </HandoffCheckbox>
          {options.map(({ strategy: { id, name } }) => (
            <HandoffCheckbox
              checked={pickedIds.has(id)}
              className="text-body text-primary last:border-b-0"
              key={id}
              onChange={(event) => {
                const { checked } = event.currentTarget;
                setPickedIds((previous) => {
                  const next = new Set(previous);
                  if (checked) next.add(id);
                  else next.delete(id);
                  return next;
                });
              }}
            >
              <span className="min-w-0 break-words">{name}</span>
            </HandoffCheckbox>
          ))}
        </fieldset>
        <div className="flex flex-col gap-3 self-start rounded-card bg-surface-tile p-4 @md:p-5 dark:bg-surface-sunken">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-meta tracking-[.01em] text-tertiary">
              {t("DashboardMarkets.embeddedYield.embedMessage")}
            </h3>
            <Button
              className={cn(
                BUTTON_CLASS,
                SOLID_BUTTON_CLASS,
                "disabled:border disabled:border-border-strong disabled:bg-surface-tile disabled:text-tertiary disabled:opacity-100"
              )}
              disabled={picked.length === 0}
              onClick={() => void copyMessage()}
              size="sm"
              type="button"
            >
              {t(
                didCopy
                  ? "Shared.SharedComponents.copied"
                  : "DashboardMarkets.embeddedYield.embedCopyMessage"
              )}
            </Button>
          </div>
          {picked.length > 0 ? (
            <div className="flex flex-col gap-3 text-body text-primary [overflow-wrap:anywhere]">
              <p className={cn(STRATEGY_ID_CLASS, "whitespace-pre-line")}>
                {strategyLines.join("\n")}
              </p>
              <div>
                {guideUrl ? <p>{guideUrl}</p> : null}
                <p>{apiKeyInstruction}</p>
              </div>
            </div>
          ) : (
            <p className="text-body text-secondary">
              {t("DashboardMarkets.embeddedYield.embedEmptyMessage")}
            </p>
          )}
          {copyError ? (
            <p className="text-meta text-error" role="alert">
              {t("DashboardMarkets.embeddedYield.embedCopyError")}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
