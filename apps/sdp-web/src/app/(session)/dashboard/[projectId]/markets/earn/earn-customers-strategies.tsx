"use client";

import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { ArrowUpRightIcon, ChevronDownIcon } from "lucide-react";
import { type ComponentProps, useId, useMemo, useState } from "react";
import { RecordFacts } from "@/app/(session)/dashboard/[projectId]/payments/payments-record";
import { RecordBlock } from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
import { useLocale, useTranslations } from "@/i18n/provider";
import { type CustomerStrategyRow, formatCustomerHolding } from "./earn-customers-data";
import {
  CustomerHoldingValue,
  CustomerWalletAddress,
  useCustomerCounts,
} from "./earn-customers-wallets";
import { earnDetailLine } from "./earn-format";
import { earnMintAsset, earnStrategyReferenceKey } from "./earn-strategy";
import { EarnStrategyDetails } from "./earn-strategy-details";
import type { EarnBreakdownItem } from "./earn-value-breakdown";
import { EarnValueBreakdown } from "./earn-value-breakdown-view";
import { CUSTOMER_STRATEGY_ROW } from "./embedded-yield-layout";
import { StrategyDetailsModal } from "./strategy-details-modal";
import { useStrategyDisclosure } from "./use-strategy-disclosure";

/** The design lists five wallets under an open strategy, then offers the rest. */
const WALLET_PREVIEW_LIMIT = 5;

/** The open list's two columns from 42rem: the wallet, then its value under the row's. */
const PREVIEW_COLUMNS = "@2xl:grid @2xl:grid-cols-[minmax(0,1.4fr)_1fr] @2xl:gap-x-4";

/** A quiet text action with the design's arrow, which leans toward where it goes on hover. */
function QuietAction({ children, className, ...props }: ComponentProps<"button">) {
  return (
    <button
      className={cn(
        "group/action inline-flex min-h-6 items-center gap-1 rounded-sm font-medium text-secondary outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-[var(--button-focus-ring)]",
        className
      )}
      type="button"
      {...props}
    >
      {children}
      <ArrowUpRightIcon
        aria-hidden="true"
        className="size-3.5 shrink-0 text-tertiary transition-[translate,color] group-hover/action:translate-x-0.75 group-hover/action:-translate-y-0.75 group-hover/action:text-primary motion-reduce:transition-none"
      />
    </button>
  );
}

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

  if (!definition) {
    return (
      <span className="text-secondary">
        {t(
          loading
            ? "DashboardMarkets.customers.loadingStrategyDetails"
            : "DashboardMarkets.customers.strategyDetailsUnavailable"
        )}
      </span>
    );
  }

  return (
    <>
      <QuietAction aria-haspopup="dialog" data-earn-details-id={detailsId} onClick={open}>
        {t("DashboardMarkets.customers.openStrategy")}
      </QuietAction>
      {isOpen ? (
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

/**
 * An open strategy's largest wallets, inset under its name: each wallet and what it holds there,
 * a note on any that did not answer, then Show all and Open the strategy.
 */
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
  const preview = row.wallets.slice(0, WALLET_PREVIEW_LIMIT);
  const hasMore = row.walletCount > preview.length;
  // The row above names the mint; amounts in another one keep their ticker.
  const bareMint = row.tokenMint;
  // Unread wallets sort last, so a withheld total can rest on one the preview leaves out.
  const unexplained =
    row.holding === undefined && preview.every((wallet) => wallet.holding !== undefined);

  return (
    <div className="ps-10 pt-2 pb-5 text-body">
      {preview.length > 0 ? (
        <>
          <div
            aria-hidden="true"
            className={cn("hidden pb-2 text-meta text-tertiary", PREVIEW_COLUMNS)}
          >
            <span>{t("DashboardMarkets.customers.customerWallet")}</span>
            <span className="text-right @2xl:pe-7">{t("DashboardMarkets.customers.valueNow")}</span>
          </div>
          <ul className="flex flex-col">
            {preview.map(({ address, holding }) => (
              <li
                className={cn(
                  "flex flex-col gap-0.5 border-t border-border-subtle py-2.5 @2xl:items-center",
                  PREVIEW_COLUMNS
                )}
                key={address}
              >
                <CustomerWalletAddress address={address} />
                <CustomerHoldingValue
                  bareMint={bareMint}
                  className="hidden text-right @2xl:block @2xl:pe-7"
                  holding={holding}
                />
                <span className="text-meta text-secondary tabular-nums @2xl:hidden">
                  {holding === undefined ? (
                    <span className="text-tertiary">
                      {t("DashboardMarkets.customers.couldNotRead")}
                    </span>
                  ) : (
                    t("DashboardMarkets.customers.walletValue", {
                      value: formatCustomerHolding(holding, locale, bareMint),
                    })
                  )}
                </span>
                {holding === undefined ? (
                  <p className="max-w-prose text-xs text-secondary @2xl:col-span-full">
                    {t("DashboardMarkets.customers.walletDidNotAnswer")}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {row.hasIncompleteWallets || unexplained ? (
        <p className="max-w-prose border-t border-border-subtle py-2.5 text-xs text-secondary">
          {t("DashboardMarkets.customers.unreadWallets")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 border-t border-border-subtle pt-3 text-meta">
        {hasMore ? (
          <>
            <span className="text-secondary tabular-nums">
              {t("DashboardMarkets.customers.largestWallets", {
                visible: preview.length,
                total: row.walletCount,
              })}
            </span>
            <QuietAction onClick={() => onShowAll(row.id)}>
              {t("DashboardMarkets.customers.showAllWallets", { count: row.walletCount })}
            </QuietAction>
          </>
        ) : null}
        <OpenStrategy definition={definition} loading={detailsLoading} name={row.name} />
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
  const counts = useCustomerCounts();
  const detailsId = useId();
  const asset = row.tokenMint ? earnMintAsset(row.tokenMint) : undefined;
  return (
    <li
      className={cn(
        // The wash covers the rules around a hovered row: its own while closed, and the one above.
        "border-b border-border-subtle last:border-b-0 [&:has(+*>button:hover)]:border-b-transparent",
        !isOpen && "has-[>button:hover]:border-b-transparent"
      )}
    >
      <button
        aria-controls={detailsId}
        aria-expanded={isOpen}
        className={cn(
          CUSTOMER_STRATEGY_ROW,
          "text-left text-body text-primary outline-none hover:bg-fill-subtle focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-strong"
        )}
        onClick={() => onToggle(row.id)}
        type="button"
      >
        {/* The design's 28px row mark, on `md`'s monogram. */}
        {asset ? (
          <TokenMark className="size-7" mint={asset.mint} size="md" symbol={asset.symbol} />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="break-words font-medium">{row.name}</span>
          <span className="text-xs text-secondary tabular-nums">
            <RecordFacts
              facts={[counts.wallets(row.walletCount), counts.positions(row.positionCount)]}
            />
          </span>
        </span>
        <CustomerHoldingValue className="shrink-0 font-medium" holding={row.holding} />
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-tertiary transition-transform motion-reduce:transition-none",
            isOpen && "rotate-180"
          )}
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
  const locale = useLocale();
  const counts = useCustomerCounts();
  const [view, setView] = useState("list");
  // A strategy in another currency gets no dollar slice; its row states what it holds instead.
  const breakdown = rows.map(
    (row): EarnBreakdownItem => ({
      id: row.id,
      name: row.name,
      value: row.dollars.status === "read" ? row.dollars.value : undefined,
      unread: row.dollars.status === "unread",
      note: earnDetailLine([counts.wallets(row.walletCount), counts.positions(row.positionCount)]),
      absent: row.holding && formatCustomerHolding(row.holding, locale),
    })
  );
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
        // The design's first wash starts 12px under the head and its text 24px: the block's 16px
        // gap less 4px.
        <ul className="-mt-1 flex flex-col">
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
          absentLabel={t("DashboardMarkets.customers.couldNotRead")}
          // The design sets the figure 24px under the head: the block's 16px gap and 8px more.
          className="mt-2"
          items={breakdown}
          label={t("DashboardMarkets.customers.strategyBreakdown")}
          otherLabel={t("DashboardMarkets.customers.other")}
          otherNote={counts.strategies}
        />
      )}
    </RecordBlock>
  );
}
