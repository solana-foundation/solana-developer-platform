"use client";

import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { cn } from "@sdp/ui/cn";
import { FilterMenu, FilterMenuOptions } from "@sdp/ui/filter-menu";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { ListToolbar } from "@sdp/ui/list-toolbar";
import { SearchInput } from "@sdp/ui/search-input";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import { CheckIcon, CircleAlertIcon, CopyIcon, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useCopy } from "@/lib/use-copy";
import { usePagedList } from "@/lib/use-paged-list";
import type { CustomerStrategyRow, CustomerWalletRow } from "./earn-customers-data";
import { formatUsd } from "./earn-format";
import { CUSTOMER_WALLET_COLUMNS } from "./embedded-yield-layout";

const WALLETS_PER_PAGE = 25;

type CopyStatus = "idle" | "copied" | "failed";

function copyFeedback(status: CopyStatus): { Icon: LucideIcon; label?: MessageKey } {
  switch (status) {
    case "idle":
      return { Icon: CopyIcon };
    case "copied":
      return { Icon: CheckIcon, label: "DashboardMarkets.customers.copied" };
    case "failed":
      return { Icon: CircleAlertIcon, label: "DashboardMarkets.customers.copyFailed" };
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled copy status: ${exhaustive}`);
    }
  }
}

export function CustomerWalletAddress({ address }: { address: string }) {
  const t = useTranslations();
  const { copied, copy } = useCopy();
  const [failed, setFailed] = useState(false);

  const clipboardStatus = copied ? "copied" : "idle";
  const { Icon, label } = copyFeedback(failed ? "failed" : clipboardStatus);
  const feedback = label === undefined ? undefined : t(label);

  return (
    <span className="inline-flex max-w-full items-center gap-0.5">
      <span className="truncate" title={address}>
        {truncateMiddle(address, 5, 5)}
      </span>
      <Button
        aria-label={t("DashboardMarkets.customers.copyAddress", { address })}
        className="shrink-0"
        title={failed ? feedback : undefined}
        onClick={async () => {
          setFailed(false);
          try {
            await copy(address);
          } catch {
            setFailed(true);
          }
        }}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <Icon aria-hidden="true" />
      </Button>
      <span className="sr-only" role="status">
        {feedback}
      </span>
    </span>
  );
}

export function CustomerValue({ value, locale }: { value?: string; locale: string }) {
  const t = useTranslations();
  return value === undefined ? (
    <StatusText tone="attention">{t("DashboardMarkets.customers.couldNotRead")}</StatusText>
  ) : (
    <span className="whitespace-nowrap tabular-nums">{formatUsd(value, locale)}</span>
  );
}

const WALLET_HEADERS = [
  ["wallet", "DashboardMarkets.customers.customerWallet"],
  ["strategies", "DashboardMarkets.customers.strategies"],
  ["positions", "DashboardMarkets.customers.positions"],
  ["value", "DashboardMarkets.customers.valueInStrategies"],
] as const;

interface WalletQuery {
  search: string;
  strategyId?: string | null;
}

export function CustomersByWallet({
  wallets,
  strategies,
  defaultStrategyId,
}: {
  wallets: readonly CustomerWalletRow[];
  strategies: readonly CustomerStrategyRow[];
  defaultStrategyId: string | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const [query, setQuery] = useState<WalletQuery>({ search: "" });
  const filter = query.strategyId === undefined ? defaultStrategyId : query.strategyId;
  const strategy = strategies.find((row) => row.id === filter);
  const options = useMemo(
    () => strategies.map((row) => ({ value: row.id, label: row.name })),
    [strategies]
  );
  const source = strategy?.wallets ?? wallets;
  const search = query.search;
  const matched = useMemo(() => {
    const address = search.trim().toLowerCase();
    return address ? source.filter((row) => row.address.toLowerCase().includes(address)) : source;
  }, [source, search]);
  const { page, pageCount, visible, reset, setPage } = usePagedList(matched, WALLETS_PER_PAGE);
  const updateQuery = (change: Partial<WalletQuery>) => {
    setQuery((current) => ({ ...current, ...change }));
    reset();
  };

  return (
    <>
      <ListToolbar
        filters={
          <FilterMenu
            label={t("DashboardMarkets.customers.filter")}
            searchPlaceholder={t("DashboardMarkets.customers.searchFilters")}
            sections={[
              {
                id: "strategy",
                label: t("DashboardMarkets.customers.strategy"),
                value: strategy?.name,
                content: (
                  <FilterMenuOptions
                    anyLabel={t("DashboardMarkets.customers.allStrategies")}
                    onChange={(strategyId) => updateQuery({ strategyId: strategyId ?? null })}
                    options={options}
                    value={strategy?.id}
                  />
                ),
              },
            ]}
          />
        }
      >
        <SearchInput
          className="min-w-0 flex-1 sm:w-56 sm:flex-none"
          clear={{
            label: t("DashboardMarkets.customers.clearSearch"),
            onClear: () => updateQuery({ search: "" }),
          }}
          onChange={(event) => updateQuery({ search: event.currentTarget.value })}
          placeholder={t("DashboardMarkets.customers.searchWallet")}
          value={search}
        />
      </ListToolbar>
      {visible.length > 0 ? (
        <Table className="[--table-cell-padding-x:0.375rem] @lg:[--table-cell-padding-x:0.75rem] [&_table]:table-fixed">
          <caption className="sr-only">{t("DashboardMarkets.customers.byWallet")}</caption>
          <TableHeader>
            <TableRow>
              {WALLET_HEADERS.map(([column, label]) => (
                <TableHead
                  className={cn(
                    PAYMENTS_TABLE_HEAD,
                    CUSTOMER_WALLET_COLUMNS[column],
                    "whitespace-normal"
                  )}
                  key={column}
                  scope="col"
                >
                  {t(label)}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((row) => (
              <TableRow key={row.address}>
                <TableCell className={PAYMENTS_TABLE_CELL}>
                  <CustomerWalletAddress address={row.address} />
                </TableCell>
                <TableCell align="right" className={PAYMENTS_TABLE_CELL} numeric>
                  {count.format(row.strategyCount)}
                </TableCell>
                <TableCell align="right" className={PAYMENTS_TABLE_CELL} numeric>
                  {row.positionCount === undefined ? "—" : count.format(row.positionCount)}
                </TableCell>
                <TableCell align="right" className={cn(PAYMENTS_TABLE_CELL, "whitespace-normal")}>
                  <CustomerValue locale={locale} value={row.value} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <ListEmptyState
          message={t("DashboardMarkets.customers.noWalletMatch")}
          action={
            filter || search ? (
              <Button
                onClick={() => updateQuery({ strategyId: null, search: "" })}
                size="sm"
                type="button"
                variant="secondary"
              >
                {t("DashboardMarkets.customers.clearFilters")}
              </Button>
            ) : undefined
          }
        />
      )}
      {pageCount > 1 ? (
        <ArrowPagination onPageChange={setPage} page={page} pageCount={pageCount} />
      ) : null}
    </>
  );
}
