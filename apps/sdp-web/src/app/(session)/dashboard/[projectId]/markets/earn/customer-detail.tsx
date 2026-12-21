"use client";

import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import type { CustomerLedger, EarnCorePositionSummary } from "@sdp/types/earn-core";
import { compareEarnHistory } from "@sdp/types/operations";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { RecordBlock } from "@/components/refresh-record";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { transactionHref } from "@/lib/payments-routes";
import { formatExactAmount } from "@/lib/token-amount-format";
import { useProjectHref, useProjectId } from "@/lib/use-dashboard-project";
import { buildCustomersPortfolio, type CustomerHolding } from "./earn-customers-data";
import { tokenSymbol } from "./earn-format";
import { deliveredAmount, formatMovementTickerAmount } from "./earn-movement-status";
import { earnStrategyReferenceKey } from "./earn-strategy";

function CustomerOperations({ address, records }: { address: string; records: CustomerLedger[] }) {
  const project = useProjectId();
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const t = useTranslations();
  const locale = useLocale();
  const zone = useTimeZone();
  const href = useProjectHref();
  const { data, error, isLoading, mutate } = useSWR(
    ["customer-operations", project, address, cursor],
    () =>
      earnDashboardClient.operations({
        ownerAddress: address,
        includeLegacy: "true",
        cursor,
        limit: 25,
      }),
    { keepPreviousData: false }
  );
  const rows = data
    ? [...data.operations, ...(data.legacyMovements ?? [])].sort(compareEarnHistory)
    : undefined;
  return (
    <RecordBlock title={t("DashboardMarkets.customers.history")}>
      {error && (
        <Callout variant="warning">
          {t("DashboardMarkets.customers.readFailed")}{" "}
          <Button onClick={() => void mutate()}>{t("DashboardMarkets.customers.refresh")}</Button>
        </Callout>
      )}
      <div aria-busy={isLoading} className="divide-y divide-border-subtle">
        {isLoading && !data && <p role="status">{t("Shared.SharedComponents.loading")}</p>}
        {rows?.length === 0 && <p>{t("DashboardEarn.core.noOperationsTitle")}</p>}
        {rows?.map((op) => {
          if ("direction" in op) {
            const strategy = records.find((record) => record.id === op.positionId)?.label;
            const status =
              op.status === "submitted"
                ? t("DashboardPayments.transactions.processing")
                : op.status === "requested"
                  ? t("DashboardPayments.transactions.pending")
                  : t(`DashboardPayments.transactions.${op.status}`);
            return (
              <div key={op.id} className="grid gap-2 py-3 text-body sm:grid-cols-3">
                <div>
                  <Link
                    className="underline"
                    href={href(`${transactionHref(op.id)}?scope=customers`)}
                  >
                    {t(
                      op.direction === "deposit"
                        ? "DashboardMarkets.customers.deposit"
                        : "DashboardMarkets.customers.withdrawal"
                    )}
                  </Link>
                  {strategy && <span className="text-secondary"> · {strategy}</span>}
                  <p className="break-all text-meta text-secondary">{op.id}</p>
                </div>
                <div>
                  {status}
                  <p className="text-meta text-secondary">
                    {formatDateTime(locale, zone, op.createdAt)}
                  </p>
                </div>
                <div className="tabular-nums sm:text-right">
                  {op.settled && op.mint
                    ? formatExactAmount(op.settled, locale, tokenSymbol(op.mint))
                    : "—"}
                </div>
              </div>
            );
          }
          const movement =
            op.resourceRef?.kind === "earn.movement" ? op.resourceRef.id : op.result?.movementId;
          const amount = deliveredAmount(op);
          const positionId =
            op.result?.positionId ??
            (op.intent.kind === "earn.withdraw" ? op.intent.positionId : undefined);
          const strategy = records.find((record) => record.id === positionId)?.label;
          const title = t(
            op.kind === "earn.deposit"
              ? "DashboardMarkets.customers.deposit"
              : "DashboardMarkets.customers.withdrawal"
          );
          return (
            <div key={op.id} className="grid gap-2 py-3 text-body sm:grid-cols-3">
              <div>
                {movement ? (
                  <Link
                    className="underline"
                    href={href(`${transactionHref(movement)}?scope=customers`)}
                  >
                    {title}
                  </Link>
                ) : (
                  title
                )}
                {strategy && <span className="text-secondary"> · {strategy}</span>}
                <p className="break-all text-meta text-secondary">{op.id}</p>
              </div>
              <div>
                {t(`DashboardEarn.core.status.${op.status}`)}
                <p className="text-meta text-secondary">
                  {formatDateTime(locale, zone, op.createdAt)}
                </p>
              </div>
              <div className="tabular-nums sm:text-right">
                {amount
                  ? formatExactAmount(amount.value, locale, tokenSymbol(amount.mint))
                  : formatMovementTickerAmount(op, locale, t)}
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={!cursor}
          onClick={() => setPages(pages.slice(0, -1))}
        >
          {t("DashboardMarkets.customers.newer")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!data?.nextCursor}
          onClick={() => {
            if (data?.nextCursor) setPages([...pages, data.nextCursor]);
          }}
        >
          {t("DashboardMarkets.customers.older")}
        </Button>
      </div>
    </RecordBlock>
  );
}

export function CustomerDetail({
  address,
  summary,
}: {
  address: string;
  summary: EarnCorePositionSummary;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const zone = useTimeZone();
  const portfolio = buildCustomersPortfolio(summary);
  const active = portfolio.wallets.find((row) => row.address === address);
  const records =
    summary.customerHistory?.positions.filter((row) => row.ownerAddress === address) ?? [];
  const reference = summary.customerHistory?.references[address];
  const exact = (value: string | undefined, mint: string) =>
    formatExactAmount(value, locale, tokenSymbol(mint));
  const holding = (values: CustomerHolding) =>
    values === undefined
      ? "—"
      : values.length === 0
        ? "0"
        : values.map((row) => exact(row.value, row.tokenMint)).join(", ");
  const strategies = new Map<
    string,
    { name: string; holding: CustomerHolding; state: "active" | "closed" | "pending" }
  >();
  const missing = new Set<string>();
  // A re-funded watch can have the same strategy as a closed ledger.
  // Only an exact position match proves the current instrument's basis.
  const tracked = new Set(records.map((record) => record.id));
  for (const strategy of summary.totalsByStrategy) {
    for (const position of strategy.positions ?? []) {
      if (position.ownerAddress === address && !tracked.has(position.id))
        missing.add(position.tokenMint);
    }
  }
  for (const row of portfolio.strategies) {
    const wallet = row.wallets.find((item) => item.address === address);
    if (!wallet) continue;
    strategies.set(row.id, { name: row.name, holding: wallet.holding, state: "active" });
    if (
      !records.some(
        (item) => earnStrategyReferenceKey(item.provider, item.providerReference) === row.id
      ) &&
      row.tokenMint
    )
      missing.add(row.tokenMint);
  }
  for (const record of records) {
    const key = earnStrategyReferenceKey(record.provider, record.providerReference);
    if (!strategies.has(key))
      strategies.set(key, {
        name: record.label,
        holding: [],
        state: record.pending ? "pending" : "closed",
      });
    else if (record.pending) {
      const current = strategies.get(key);
      if (current) current.state = "pending";
    }
  }
  const totals = (field: "deposits" | "withdrawals" | "earned") => {
    const mints = new Set([...records.map((row) => row.tokenMint), ...missing]);
    return (
      Array.from(mints, (mint) => {
        const values = records.filter((row) => row.tokenMint === mint).map((row) => row[field]);
        if (
          !values.length ||
          (field === "earned" && missing.has(mint)) ||
          values.some((v) => v === null)
        )
          return `— ${tokenSymbol(mint)}`;
        return exact(sumSignedDecimalAmounts(values.filter((v) => v !== null)), mint);
      }).join(", ") || "—"
    );
  };
  const date = (value: CustomerLedger["firstActivity"] | undefined) =>
    value ? formatDateTime(locale, zone, value) : "—";
  const readings = [
    ["valueNow", active ? holding(active.holding) : "0"],
    ["deposits", totals("deposits")],
    ["withdrawals", totals("withdrawals")],
    ["earned", totals("earned")],
    ["first", date(records[0]?.firstActivity)],
    ["last", date(records[0]?.lastActivity)],
  ] as const;
  return (
    <>
      <div>
        <Button variant="outline" onClick={() => replaceDashboardSearchParams({ customer: null })}>
          {t("DashboardMarkets.customers.back")}
        </Button>
      </div>
      {strategies.size === 0 ? (
        <Callout variant="warning">{t("DashboardMarkets.customers.readFailed")}</Callout>
      ) : (
        <>
          <RecordBlock title={t("DashboardMarkets.customers.customerWallet")}>
            <p className="break-all">{address}</p>
            {reference && (
              <p className="text-secondary text-meta">
                {t("DashboardMarkets.customers.reference")} · {reference}
              </p>
            )}
            <dl className="grid gap-4 py-3 sm:grid-cols-2 lg:grid-cols-3">
              {readings.map(([key, value]) => (
                <div key={key}>
                  <dt className="text-secondary text-meta">
                    {t(`DashboardMarkets.customers.${key}`)}
                  </dt>
                  <dd className="tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-meta text-secondary">
              {t("DashboardMarkets.customers.settlementHint")}
            </p>
          </RecordBlock>
          <RecordBlock title={t("DashboardMarkets.customers.strategies")}>
            <ul className="divide-y divide-border-subtle">
              {Array.from(strategies, ([id, row]) => (
                <li key={id} className="flex flex-wrap justify-between gap-3 py-3 text-body">
                  <span>
                    {row.name} · {t(`DashboardMarkets.customers.${row.state}`)}
                  </span>
                  <span className="tabular-nums">{holding(row.holding)}</span>
                </li>
              ))}
            </ul>
          </RecordBlock>
          <CustomerOperations key={address} address={address} records={records} />
        </>
      )}
    </>
  );
}
