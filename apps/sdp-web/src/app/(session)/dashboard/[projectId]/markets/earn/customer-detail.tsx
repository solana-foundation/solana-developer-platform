"use client";

import type {
  CustomerLedger,
  EarnCorePositionSummary,
  EarnCoreStrategy,
} from "@sdp/types/earn-core";
import { compareEarnHistory, type LegacyEarnMovement } from "@sdp/types/operations";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { StatusText } from "@sdp/ui/status-text";
import { isAddress } from "@solana/kit";
import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { useCursorPagination } from "@/app/(session)/dashboard/[projectId]/activity/use-cursor-pagination";
import { DashboardIdentity } from "@/components/dashboard-identity";
import { RecordBlock } from "@/components/refresh-record";
import { TokenMark } from "@/components/token-mark";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { transactionHref } from "@/lib/payments-routes";
import { useProjectHref, useProjectId } from "@/lib/use-dashboard-project";
import { CustomerReference, type ReferenceState } from "./customer-reference";
import { customerFigures, useCustomerStats } from "./customer-summary";
import {
  buildCustomersPortfolio,
  type CustomerStrategyRow,
  formatCustomerHolding,
} from "./earn-customers-data";
import { CustomerHoldingValue } from "./earn-customers-wallets";
import { formatTickerAmount, tokenSymbol } from "./earn-format";
import {
  earnMovementStatus,
  formatMovementTickerAmount,
  isEarnMovement,
  recordedMovementId,
} from "./earn-movement-status";
import { EarnSummary } from "./earn-page-blocks";
import { earnQueryKeys } from "./earn-query-key";
import { earnStrategyReferenceKey } from "./earn-strategy";

function legacyMovementStatus(
  status: LegacyEarnMovement["status"],
  t: ReturnType<typeof useTranslations>
) {
  switch (status) {
    case "submitted":
      return t("DashboardPayments.transactions.processing");
    case "requested":
      return t("DashboardPayments.transactions.pending");
    case "confirmed":
    case "failed":
    case "finalized":
      return t(`DashboardPayments.transactions.${status}`);
    default:
      return status satisfies never;
  }
}

/** A settled movement from before operations, signed as a debit or a credit like the newer ones. */
function legacyMovementAmount({ direction, mint, settled }: LegacyEarnMovement, locale: string) {
  if (mint === null || settled === null) return "—";
  const sign = direction === "deposit" ? "−" : "+";
  return `${sign}${formatTickerAmount({ mint, value: settled }, locale)}`;
}

function CustomerOperations({
  address,
  records,
  strategyIds,
}: {
  address: string;
  records: CustomerLedger[];
  strategyIds: ReadonlyMap<string, string>;
}) {
  function strategyLabel(positionId: string | null | undefined) {
    const record = records.find((record) => record.id === positionId);
    if (!record) return null;
    const id = strategyIds.get(earnStrategyReferenceKey(record.provider, record.providerReference));
    return id ? (
      <DashboardIdentity target={{ kind: "strategy", id }}>{record.label}</DashboardIdentity>
    ) : (
      record.label
    );
  }
  const project = useProjectId();
  const [page, setPage] = useState<{ cursor?: string; cursors: string[] }>({ cursors: [] });
  const { cursor } = page;
  const t = useTranslations();
  const locale = useLocale();
  const zone = useTimeZone();
  const href = useProjectHref();
  const { data, error, isLoading, mutate } = useSWR(
    earnQueryKeys.customerOperations(project, address, cursor),
    () =>
      earnDashboardClient.operations({
        ownerAddress: address,
        includeLegacy: "true",
        cursor,
        limit: 25,
      }),
    { keepPreviousData: false }
  );
  const pagination = useCursorPagination(page, data?.nextCursor ?? null, setPage);
  const rows = data
    ? [...data.operations.filter(isEarnMovement), ...(data.legacyMovements ?? [])].sort(
        compareEarnHistory
      )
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
            const strategy = strategyLabel(op.positionId);
            const status = legacyMovementStatus(op.status, t);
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
                <div className="tabular-nums sm:text-right">{legacyMovementAmount(op, locale)}</div>
              </div>
            );
          }
          const movement = recordedMovementId(op);
          const status = earnMovementStatus(op);
          const positionId =
            op.result?.positionId ??
            (op.intent.kind === "earn.withdraw" ? op.intent.positionId : undefined);
          const strategy = strategyLabel(positionId);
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
                <StatusText tone={status.tone}>
                  {t(`DashboardEarn.movementStatus.${status.word}`)}
                </StatusText>
                <p className="text-meta text-secondary">
                  {formatDateTime(locale, zone, op.createdAt)}
                </p>
              </div>
              <div className="tabular-nums sm:text-right">
                {formatMovementTickerAmount(op, locale, t)}
              </div>
            </div>
          );
        })}
      </div>
      {pagination.pageCount > 1 && (
        <ArrowPagination
          className="mt-4"
          page={pagination.page}
          pageCount={pagination.pageCount}
          disabled={isLoading}
          onPageChange={pagination.goToPage}
        />
      )}
    </RecordBlock>
  );
}

export function CustomerDetail({
  address,
  summary,
  definitions,
}: {
  address: string;
  summary: EarnCorePositionSummary;
  definitions: readonly EarnCoreStrategy[] | undefined;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const zone = useTimeZone();
  const [referenceState, setReferenceState] = useState<ReferenceState>({ stage: "viewing" });
  const portfolio = buildCustomersPortfolio(summary);
  const active = portfolio.wallets.find((row) => row.address === address);
  const records =
    summary.customerHistory?.positions.filter((row) => row.ownerAddress === address) ?? [];
  const incomplete =
    active?.holding === undefined && Boolean(active || portfolio.hasIncompleteWallets);
  const figures = customerFigures(summary, new Set([address]), definitions, locale, incomplete);
  const stats = useCustomerStats(figures);
  const strategyIds = new Map(
    definitions?.map((row) => [
      earnStrategyReferenceKey(row.provider, row.providerReference),
      row.id,
    ])
  );
  const strategies = new Map<
    string,
    Pick<CustomerStrategyRow, "name" | "tokenMint" | "holding"> & {
      state: "active" | "closed" | "pending";
    }
  >();
  for (const row of portfolio.strategies) {
    const wallet = row.wallets.find((item) => item.address === address);
    if (!wallet) continue;
    const { name, tokenMint } = row;
    strategies.set(row.id, { name, tokenMint, holding: wallet.holding, state: "active" });
  }
  for (const record of records) {
    const key = earnStrategyReferenceKey(record.provider, record.providerReference);
    if (!strategies.has(key))
      strategies.set(key, {
        name: record.label,
        tokenMint: record.tokenMint,
        holding: [],
        state: record.pending ? "pending" : "closed",
      });
    else if (record.pending) {
      const current = strategies.get(key);
      if (current) current.state = "pending";
    }
  }
  const date = (value: CustomerLedger["firstActivity"] | undefined) =>
    value ? formatDateTime(locale, zone, value) : "—";
  const readings = [
    ["deposits", figures.deposits],
    ["withdrawals", figures.withdrawals],
    ["first", date(records[0]?.firstActivity)],
    ["last", date(records[0]?.lastActivity)],
  ] as const;
  return (
    <>
      <div>
        <Button
          variant="outline"
          disabled={referenceState.stage === "saving"}
          onClick={() => replaceDashboardSearchParams({ customer: null })}
        >
          {t("DashboardMarkets.customers.back")}
        </Button>
      </div>
      {isAddress(address) ? (
        <RecordBlock title={t("DashboardMarkets.customers.customerWallet")}>
          <p className="break-all">
            <DashboardIdentity target={{ kind: "address", address }} copyAddress={address}>
              {address}
            </DashboardIdentity>
          </p>
          {strategies.size > 0 && (
            <CustomerReference
              address={address}
              history={summary.customerHistory}
              state={referenceState}
              onChange={setReferenceState}
            />
          )}
        </RecordBlock>
      ) : (
        <Callout variant="warning">{t("DashboardMarkets.customers.readFailed")}</Callout>
      )}
      {strategies.size > 0 && (
        <>
          <EarnSummary
            label={t("DashboardMarkets.overview.inStrategies")}
            hint={t("DashboardMarkets.customers.dollarHint")}
            figure={incomplete ? "—" : formatCustomerHolding(active?.holding ?? [], locale)}
            stats={[
              ...stats,
              {
                id: "active",
                label: t("DashboardMarkets.customers.activeStrategies"),
                value: incomplete ? "—" : figures.activeStrategies,
              },
            ]}
          />
          <div>
            <dl className="grid gap-4 py-3 sm:grid-cols-2 lg:grid-cols-4">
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
          </div>
          <RecordBlock title={t("DashboardMarkets.customers.strategies")}>
            <ul className="divide-y divide-border-subtle">
              {Array.from(strategies, ([id, row]) => {
                const strategyId = strategyIds.get(id);
                const { holding, tokenMint } = row;
                return (
                  <li key={id} className="flex items-center gap-2 py-3 text-body">
                    {tokenMint ? (
                      <TokenMark mint={tokenMint} size="xs" symbol={tokenSymbol(tokenMint)} />
                    ) : null}
                    <span className="min-w-0 flex-1">
                      {strategyId ? (
                        <DashboardIdentity target={{ kind: "strategy", id: strategyId }}>
                          {row.name}
                        </DashboardIdentity>
                      ) : (
                        row.name
                      )}{" "}
                      · {t(`DashboardMarkets.customers.${row.state}`)}
                    </span>
                    <CustomerHoldingValue
                      className="shrink-0"
                      holding={holding}
                      tokenMint={tokenMint}
                    />
                  </li>
                );
              })}
            </ul>
          </RecordBlock>
        </>
      )}
      {/* An operation can precede the first settled position. */}
      {isAddress(address) && (
        <CustomerOperations
          key={address}
          address={address}
          records={records}
          strategyIds={strategyIds}
        />
      )}
    </>
  );
}
