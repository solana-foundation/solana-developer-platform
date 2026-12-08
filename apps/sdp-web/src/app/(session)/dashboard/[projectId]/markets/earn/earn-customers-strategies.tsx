"use client";

import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { ChevronRightIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { RecordBlock } from "@/components/refresh-record";
import { useLocale, useTranslations } from "@/i18n/provider";
import type { CustomerStrategyRow } from "./earn-customers-data";
import { CustomerValue, CustomerWalletAddress } from "./earn-customers-wallets";
import { sortByOptionalDecimal } from "./earn-decimal";
import { earnDetailLine } from "./earn-format";
import { EarnRowIdentity } from "./earn-page-blocks";
import { earnMintAsset, earnStrategyReferenceKey } from "./earn-strategy";
import { EarnStrategyDetails } from "./earn-strategy-details";
import { EarnValueBreakdown } from "./earn-value-breakdown-view";
import { CUSTOMER_STRATEGY_ROW } from "./embedded-yield-layout";
import { StrategyDetailsModal } from "./strategy-details-modal";
import { useStrategyDisclosure } from "./use-strategy-disclosure";

const WALLET_PREVIEW_LIMIT = 5;

function OpenStrategy({
  definition,
  loading,
  name,
}: {
  definition: EarnCoreStrategy | undefined;
  loading: boolean;
  name: string;
}) {
  const t = useTranslations();
  const { detailsId, isOpen, open, close } = useStrategyDisclosure();

  return (
    <>
      {definition ? (
        <Button
          aria-haspopup="dialog"
          data-earn-details-id={detailsId}
          onClick={open}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("DashboardMarkets.customers.openStrategy")}
        </Button>
      ) : (
        <p className="text-meta text-secondary">
          {t(
            loading
              ? "DashboardMarkets.customers.loadingStrategyDetails"
              : "DashboardMarkets.customers.strategyDetailsUnavailable"
          )}
        </p>
      )}
      {isOpen && definition ? (
        <StrategyDetailsModal
          action={
            definition.termsUrl ? (
              <Button asChild size="sm" variant="secondary">
                <a href={definition.termsUrl} rel="noreferrer" target="_blank">
                  {t("DashboardMarkets.customers.providerTerms")}
                </a>
              </Button>
            ) : undefined
          }
          detailsId={detailsId}
          name={name}
          onClose={close}
        >
          <EarnStrategyDetails strategy={definition} />
        </StrategyDetailsModal>
      ) : null}
    </>
  );
}

function StrategyWalletPreview({
  row,
  definition,
  detailsLoading,
  onShowAll,
}: {
  row: CustomerStrategyRow;
  definition: EarnCoreStrategy | undefined;
  detailsLoading: boolean;
  onShowAll: (strategyId: string) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const preview = useMemo(
    () =>
      sortByOptionalDecimal(row.wallets, (wallet) => wallet.value, "descending").slice(
        0,
        WALLET_PREVIEW_LIMIT
      ),
    [row.wallets]
  );
  const hasMore = row.wallets.length > preview.length;
  const hasUnreadWallets = row.wallets.some((wallet) => wallet.value === undefined);

  return (
    <div className="mx-3 mb-3 rounded-control bg-fill-subtle px-3 py-2 text-meta">
      {preview.length > 0 ? (
        <>
          <div className="flex items-center justify-between gap-3 py-2 text-secondary">
            <span>{t("DashboardMarkets.customers.customerWallet")}</span>
            <span>{t("DashboardMarkets.customers.valueNow")}</span>
          </div>
          <ul className="divide-y divide-border-subtle">
            {preview.map(({ address, value }) => (
              <li className="flex min-h-9 items-center justify-between gap-3" key={address}>
                <CustomerWalletAddress address={address} />
                <div className="shrink-0">
                  <CustomerValue locale={locale} value={value} />
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {row.hasIncompleteWallets || hasUnreadWallets ? (
        <p className="py-2 text-secondary">{t("DashboardMarkets.customers.unreadWallets")}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2">
        <OpenStrategy definition={definition} loading={detailsLoading} name={row.name} />
        {hasMore ? (
          <div className="flex flex-wrap items-center gap-2 text-secondary">
            <span>
              {t("DashboardMarkets.customers.largestWallets", {
                visible: preview.length,
                total: row.walletCount,
              })}
            </span>
            <Button onClick={() => onShowAll(row.id)} size="sm" type="button" variant="ghost">
              {t("DashboardMarkets.customers.showAllWallets", { count: row.walletCount })}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function CustomerStrategy({
  row,
  isOpen,
  onToggle,
  definition,
  detailsLoading,
  onShowAll,
}: {
  row: CustomerStrategyRow;
  isOpen: boolean;
  onToggle: (id: string) => void;
  definition: EarnCoreStrategy | undefined;
  detailsLoading: boolean;
  onShowAll: (id: string) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const detailsId = useId();
  return (
    <li>
      <button
        aria-controls={detailsId}
        aria-expanded={isOpen}
        className={cn(
          CUSTOMER_STRATEGY_ROW,
          "text-left text-meta outline-none hover:bg-fill-subtle focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-strong"
        )}
        onClick={() => onToggle(row.id)}
        type="button"
      >
        <span className="min-w-0 flex-1">
          <EarnRowIdentity
            asset={row.tokenMint ? earnMintAsset(row.tokenMint) : undefined}
            detail={earnDetailLine([
              t(
                row.walletCount === 1
                  ? "DashboardMarkets.customers.oneWallet"
                  : "DashboardMarkets.customers.walletCount",
                { count: row.walletCount }
              ),
              t(
                row.positionCount === 1
                  ? "DashboardMarkets.customers.onePosition"
                  : "DashboardMarkets.customers.positionCount",
                { count: row.positionCount }
              ),
            ])}
            name={row.name}
          />
        </span>
        <span className="shrink-0">
          <CustomerValue locale={locale} value={row.value} />
        </span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn("size-4 shrink-0 text-tertiary", isOpen && "rotate-90")}
        />
      </button>
      <div hidden={!isOpen} id={detailsId}>
        {isOpen ? (
          <StrategyWalletPreview
            definition={definition}
            detailsLoading={detailsLoading}
            onShowAll={onShowAll}
            row={row}
          />
        ) : null}
      </div>
    </li>
  );
}

export function CustomersByStrategy({
  rows,
  definitions,
  detailsLoading,
  selectedId,
  onToggle,
  onShowAll,
}: {
  rows: readonly CustomerStrategyRow[];
  definitions: readonly EarnCoreStrategy[] | undefined;
  detailsLoading: boolean;
  selectedId: string | null;
  onToggle: (id: string | null) => void;
  onShowAll: (id: string) => void;
}) {
  const t = useTranslations();
  const [view, setView] = useState("list");
  const byId = useMemo(
    () =>
      new Map(
        definitions?.map((definition) => [
          earnStrategyReferenceKey(definition.provider, definition.providerReference),
          definition,
        ])
      ),
    [definitions]
  );

  return (
    <RecordBlock
      aside={
        <SegmentedControl
          ariaLabel={t("DashboardMarkets.customers.strategyView")}
          onChange={(next) => {
            setView(next);
            if (next === "breakdown") onToggle(null);
          }}
          options={[
            { value: "list", label: t("DashboardMarkets.customers.list") },
            { value: "breakdown", label: t("DashboardMarkets.customers.breakdown") },
          ]}
          value={view}
        />
      }
      title={t("DashboardMarkets.customers.byStrategy")}
    >
      {view === "list" ? (
        <ul className="divide-y divide-border-subtle overflow-hidden rounded-card border border-border-default">
          {rows.map((row) => (
            <CustomerStrategy
              definition={byId.get(row.id)}
              detailsLoading={detailsLoading}
              isOpen={selectedId === row.id}
              key={row.id}
              onShowAll={onShowAll}
              onToggle={onToggle}
              row={row}
            />
          ))}
        </ul>
      ) : (
        <EarnValueBreakdown
          items={rows}
          label={t("DashboardMarkets.customers.strategyBreakdown")}
          otherLabel={t("DashboardMarkets.customers.other")}
          unavailableLabel={t("DashboardMarkets.customers.couldNotRead")}
        />
      )}
    </RecordBlock>
  );
}
