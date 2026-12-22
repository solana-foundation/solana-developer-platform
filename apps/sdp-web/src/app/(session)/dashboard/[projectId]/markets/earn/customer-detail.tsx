"use client";

import type { CustomerLedger, EarnCoreStrategy, EarnCustomer } from "@sdp/types/earn-core";
import { compareEarnHistory, type LegacyEarnMovement } from "@sdp/types/operations";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { StatusText } from "@sdp/ui/status-text";
import { type Address, isAddress } from "@solana/kit";
import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { useCursorPagination } from "@/app/(session)/dashboard/[projectId]/activity/use-cursor-pagination";
import { DashboardIdentity } from "@/components/dashboard-identity";
import { RecordBlock } from "@/components/refresh-record";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { formatDateTime } from "@/lib/date-format";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { transactionHref } from "@/lib/payments-routes";
import { formatExactAmount } from "@/lib/token-amount-format";
import { useProjectHref, useProjectId } from "@/lib/use-dashboard-project";
import { CustomerReference, type ReferenceState } from "./customer-reference";
import { customerFigures, useCustomerStats, walletHoldings } from "./customer-summary";
import { positionsHolding } from "./earn-customers-data";
import { useEarnCustomers } from "./earn-data";
import { tokenSymbol } from "./earn-format";
import {
  deliveredAmount,
  earnMovementStatus,
  formatMovementTickerAmount,
  isEarnMovement,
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
                {amount
                  ? formatExactAmount(amount.value, locale, tokenSymbol(amount.mint))
                  : formatMovementTickerAmount(op, locale, t)}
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

type CustomerRead =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "missing" }
  | { status: "read"; customer: EarnCustomer };

function customerRead(
  address: string,
  { customers, error }: Pick<ReturnType<typeof useEarnCustomers>, "customers" | "error">
): CustomerRead {
  if (customers === undefined) {
    return error === undefined ? { status: "loading" } : { status: "failed" };
  }
  const customer = customers.customers.find((row) => row.ownerAddress === address);
  return customer === undefined ? { status: "missing" } : { status: "read", customer };
}

type CustomerStrategyState = "active" | "closed" | "pending";

function customerStrategies(customer: EarnCustomer) {
  const strategies = new Map<
    string,
    {
      name: string;
      positions: EarnCustomer["positions"];
      state: CustomerStrategyState;
    }
  >();
  for (const position of customer.positions) {
    const key = earnStrategyReferenceKey(position.provider, position.providerReference);
    const current = strategies.get(key);
    if (current) current.positions.push(position);
    else strategies.set(key, { name: position.label, positions: [position], state: "active" });
  }
  for (const record of customer.history) {
    const key = earnStrategyReferenceKey(record.provider, record.providerReference);
    const current = strategies.get(key);
    if (!current)
      strategies.set(key, {
        name: record.label,
        positions: [],
        state: record.pending ? "pending" : "closed",
      });
    else if (record.pending) current.state = "pending";
  }
  return Array.from(strategies, ([id, row]) => ({
    id,
    name: row.name,
    holding: positionsHolding(row.positions),
    state: row.state,
  }));
}

function CustomerRecord({
  address,
  customer,
  definitions,
  referenceState,
  onReferenceChange,
}: {
  address: string;
  customer: EarnCustomer;
  definitions: readonly EarnCoreStrategy[] | undefined;
  referenceState: ReferenceState;
  onReferenceChange: (next: ReferenceState) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const zone = useTimeZone();
  const holding = positionsHolding(customer.positions);
  const incomplete = holding === undefined;
  const figures = customerFigures(customer, definitions, locale, incomplete);
  const stats = useCustomerStats(figures);
  const strategyIds = strategyIdsByReference(definitions);
  const strategies = customerStrategies(customer);
  const records = customer.history;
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
      <RecordBlock title={t("DashboardMarkets.customers.customerWallet")}>
        <p className="break-all">
          <DashboardIdentity target={{ kind: "address", address }} copyAddress={address}>
            {address}
          </DashboardIdentity>
        </p>
        {strategies.length > 0 && (
          <CustomerReference
            address={address}
            reference={customer.reference}
            state={referenceState}
            onChange={onReferenceChange}
          />
        )}
      </RecordBlock>
      {strategies.length > 0 && (
        <>
          <EarnSummary
            label={t("DashboardMarkets.overview.inStrategies")}
            hint={t("DashboardMarkets.customers.dollarHint")}
            figure={walletHoldings(holding, locale)}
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
              {strategies.map((row) => {
                const strategyId = strategyIds.get(row.id);
                return (
                  <li key={row.id} className="flex flex-wrap justify-between gap-3 py-3 text-body">
                    <span>
                      {strategyId ? (
                        <DashboardIdentity target={{ kind: "strategy", id: strategyId }}>
                          {row.name}
                        </DashboardIdentity>
                      ) : (
                        row.name
                      )}{" "}
                      · {t(`DashboardMarkets.customers.${row.state}`)}
                    </span>
                    <span className="tabular-nums">{walletHoldings(row.holding, locale)}</span>
                  </li>
                );
              })}
            </ul>
          </RecordBlock>
        </>
      )}
    </>
  );
}

function strategyIdsByReference(definitions: readonly EarnCoreStrategy[] | undefined) {
  return new Map(
    definitions?.map((row) => [
      earnStrategyReferenceKey(row.provider, row.providerReference),
      row.id,
    ])
  );
}

function CustomerReadState({
  address,
  read,
  definitions,
  referenceState,
  onReferenceChange,
  onRetry,
}: {
  address: string;
  read: CustomerRead;
  definitions: readonly EarnCoreStrategy[] | undefined;
  referenceState: ReferenceState;
  onReferenceChange: (next: ReferenceState) => void;
  onRetry: () => void;
}) {
  const t = useTranslations();
  switch (read.status) {
    case "loading":
      return <p role="status">{t("Shared.SharedComponents.loading")}</p>;
    case "failed":
      return (
        <Callout variant="warning">
          {t("DashboardMarkets.customers.readFailed")}{" "}
          <Button onClick={onRetry}>{t("DashboardMarkets.customers.refresh")}</Button>
        </Callout>
      );
    case "missing":
      return <Callout variant="warning">{t("DashboardMarkets.customers.readFailed")}</Callout>;
    case "read":
      return (
        <CustomerRecord
          address={address}
          customer={read.customer}
          definitions={definitions}
          onReferenceChange={onReferenceChange}
          referenceState={referenceState}
        />
      );
    default: {
      const exhaustive: never = read;
      throw new Error(`Unhandled customer read: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function CustomerWallet({
  address,
  definitions,
  refreshInterval,
  referenceState,
  onReferenceChange,
}: {
  address: Address;
  definitions: readonly EarnCoreStrategy[] | undefined;
  refreshInterval: number;
  referenceState: ReferenceState;
  onReferenceChange: (next: ReferenceState) => void;
}) {
  const t = useTranslations();
  const customers = useEarnCustomers(
    { view: "all", ownerAddress: address, page: 1, pageSize: 1 },
    { refreshInterval }
  );
  const read = customerRead(address, customers);
  const strategyIds = strategyIdsByReference(definitions);
  return (
    <>
      {customers.customers && customers.error ? (
        <div role="status">
          <Callout variant="warning">{t("DashboardMarkets.customers.refreshFailed")}</Callout>
        </div>
      ) : null}
      <CustomerReadState
        address={address}
        definitions={definitions}
        onReferenceChange={onReferenceChange}
        onRetry={customers.retry}
        read={read}
        referenceState={referenceState}
      />
      {/* An operation can precede the first settled position. */}
      <CustomerOperations
        key={address}
        address={address}
        records={read.status === "read" ? read.customer.history : []}
        strategyIds={strategyIds}
      />
    </>
  );
}

export function CustomerDetail({
  address,
  definitions,
  refreshInterval,
}: {
  address: string;
  definitions: readonly EarnCoreStrategy[] | undefined;
  refreshInterval: number;
}) {
  const t = useTranslations();
  const [referenceState, setReferenceState] = useState<ReferenceState>({ stage: "viewing" });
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
        <CustomerWallet
          address={address}
          definitions={definitions}
          onReferenceChange={setReferenceState}
          referenceState={referenceState}
          refreshInterval={refreshInterval}
        />
      ) : (
        <Callout variant="warning">{t("DashboardMarkets.customers.readFailed")}</Callout>
      )}
    </>
  );
}
