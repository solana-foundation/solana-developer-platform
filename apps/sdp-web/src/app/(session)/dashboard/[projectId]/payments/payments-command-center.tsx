import type {
  PaymentsDashboardWallet,
  PaymentTransferBatch,
  PaymentTransferRecipient,
  PaymentTransferSummary,
} from "@sdp/types/payments";
import { Badge } from "@sdp/ui/badge";
import { Button } from "@sdp/ui/button";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { StatusText, type StatusTone } from "@sdp/ui/status-text";
import { ArrowDownIcon, Link2Icon, ReceiptTextIcon, Repeat2Icon } from "lucide-react";
import Link from "next/link";
import { Fragment, Suspense } from "react";
import { loadOrganizationProviderAccess } from "@/app/(session)/dashboard/[projectId]/payments/payments-provider-access.server";
import { BalanceTokenName } from "@/components/balance-token-name";
import {
  dashboardOverviewColumnsClassName,
  dashboardOverviewTilesClassName,
} from "@/components/dashboard-workspace-panel";
import { TokenMark } from "@/components/token-mark";
import { ActionTile } from "@/components/ui/action-tile";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { getEnabledRampProviders, isRampsEnabled } from "@/flags/ramps";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";
import type { MessageKey } from "@/i18n/messages";
import { getRequestLocale, getRequestTimeZone, getTranslations } from "@/i18n/server";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { projectHref } from "@/lib/dashboard-project-path";
import { filterEnabledRampProviderAccess } from "@/lib/provider-availability";
import { createTimedTrace } from "@/lib/request-tracing";
import { requestMemberRole, requestProjectId, type SdpApiClient } from "@/lib/sdp-api";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import { fetchCounterparties } from "./counterparty/counterparty-page.data";
import {
  fetchIssuedTokenSymbolsWhenIssuanceEnabled,
  fetchIssuedTokensByMintWhenIssuanceEnabled,
} from "./issued-tokens.server";
import { PaymentsActivityPanels } from "./payments-activity-panels";
import {
  PAYMENT_COMMAND_ACTION_DESTINATIONS,
  PAYMENT_COMMAND_ACTIVITY_DESTINATIONS,
  PAYMENT_COMMAND_SUMMARY_DESTINATIONS,
} from "./payments-command-center.constants";
import {
  activityTransferTypes,
  depositLineKey,
  payLineKey,
  resolveCommandCenterCounterparty,
} from "./payments-command-center.utils";
import {
  PaymentsActivitySkeleton,
  PaymentsBalanceSkeleton,
  PaymentsSummarySkeleton,
} from "./payments-command-center-skeletons";
import {
  formatCurrencyAmount,
  formatTotalBalance,
  normalizeAggregateBalances,
  resolveTokenByMint,
  resolveTotalBalance,
  resolveTransferTokenLabel,
  resolveUsdBalanceValue,
  selectTopAggregateBalanceRows,
  shortenAddress,
  statusMessageKey,
} from "./payments-overview.utils";
import {
  fetchPaymentsAggregate,
  fetchPaymentsWallets,
  fetchPaymentTransfers,
  fetchTransferBatches,
  fetchTransferBatchRecipients,
} from "./payments-page.data";
import {
  ACTIVITY_KIND_MESSAGE_KEYS,
  activityKind,
  formatDecimalAmount,
  formatElapsedShort,
  formatSignedAmount,
  PAYMENT_STATUS_TONE,
  rampFiatSide,
  summarizeBatch,
} from "./payments-presentation";
import { fetchRecurringPayments } from "./recurring/recurring-payments.data";
import { fetchPaymentRequests } from "./requests/payment-requests-page.data";
import { UnpricedHoldingsHint } from "./unpriced-holdings-hint";

type ApiClientPromise = Promise<{ request: SdpApiClient["request"] }>;
type Translate = Awaited<ReturnType<typeof getTranslations>>;

const ACTIVITY_ROW_COUNT = 5;

async function MoveMoneyActions() {
  const [t, projectId, role, rampsOffered] = await Promise.all([
    getTranslations(),
    requestProjectId(),
    requestMemberRole(),
    isRampsEnabled(),
  ]);
  // Every tile starts a payment; a read-only member has none to start.
  if (!resolveDashboardAccess(role).capabilities.canWrite) {
    return null;
  }
  return (
    <section
      className={dashboardOverviewTilesClassName}
      aria-label={t("DashboardPayments.commandCenter.moveMoney")}
      data-payments-overview-section="actions"
    >
      <ActionTile
        href={projectHref(projectId, PAYMENT_COMMAND_ACTION_DESTINATIONS.pay)}
        icon={ReceiptTextIcon}
        label={t("DashboardPayments.pay")}
        description={t(payLineKey(rampsOffered))}
      />
      <ActionTile
        href={projectHref(projectId, PAYMENT_COMMAND_ACTION_DESTINATIONS.deposit)}
        icon={ArrowDownIcon}
        label={t("DashboardPayments.deposit")}
        description={t(depositLineKey(rampsOffered))}
      />
      <ActionTile
        href={projectHref(projectId, PAYMENT_COMMAND_ACTION_DESTINATIONS.request)}
        icon={Link2Icon}
        label={t("DashboardPayments.newDesign.commandCenter.requestPayment")}
        description={t("DashboardPayments.newDesign.commandCenter.requestPaymentDescription")}
      />
      <ActionTile
        href={projectHref(projectId, PAYMENT_COMMAND_ACTION_DESTINATIONS.schedule)}
        icon={Repeat2Icon}
        label={t("DashboardPayments.commandCenter.schedule")}
        description={t("DashboardPayments.newDesign.commandCenter.scheduleDescription")}
      />
    </section>
  );
}

async function AvailableBalance({ apiClientPromise }: { apiClientPromise: ApiClientPromise }) {
  const [{ request }, t, locale] = await Promise.all([
    apiClientPromise,
    getTranslations(),
    getRequestLocale(),
  ]);
  const trace = createTimedTrace("dashboard.payments.overview.balance");
  const [result, issuedTokensByMint] = await Promise.all([
    trace.step("fetch_aggregate", () => fetchPaymentsAggregate(request)),
    trace.step("fetch_issued_token_symbols", () =>
      fetchIssuedTokensByMintWhenIssuanceEnabled(request)
    ),
  ]);
  trace.log({
    ok: result.ok,
    requestCount: 2,
    responseBytes: new TextEncoder().encode(JSON.stringify(result.data ?? null)).byteLength,
  });
  const heading = (
    <h2 className="text-meta text-secondary">
      {t("DashboardPayments.commandCenter.availableBalance")}
    </h2>
  );
  if (!result.ok || !result.data) {
    return (
      <section className="min-w-0" data-payments-overview-section="balance">
        {heading}
        <p className="mt-3 text-body text-tertiary">
          {t("DashboardPayments.commandCenter.balanceUnavailable")}
        </p>
      </section>
    );
  }

  const aggregateBalances = result.data.balances ?? [];
  const balances = normalizeAggregateBalances(aggregateBalances);
  const topBalances = selectTopAggregateBalanceRows(balances, {}).slice(0, 3);
  // The aggregate answered, so no rows at all means nothing is held: $0.00, not a missing total.
  const totalBalance = aggregateBalances.length === 0 ? 0 : resolveTotalBalance(aggregateBalances);
  return (
    <section className="min-w-0" data-payments-overview-section="balance">
      {heading}
      <p className="mt-1.5 flex items-center gap-2 text-amount font-medium text-primary tabular-nums">
        {formatTotalBalance(totalBalance, locale)}
        <UnpricedHoldingsHint balances={aggregateBalances} />
      </p>
      {topBalances.length > 0 ? (
        // 52px pitch: a 36px mark beside a 16px name over its 13px amount, 16px apart.
        <ul className="mt-8 space-y-4">
          {topBalances.map((balance) => {
            const resolved = resolveTokenByMint(balance.mint, issuedTokensByMint, balance.token);
            const usdValue = resolveUsdBalanceValue(balance);
            return (
              <li
                key={`${balance.token}-${balance.mint}`}
                className="flex min-w-0 items-center gap-4"
              >
                <TokenMark
                  mint={resolved.mint}
                  symbol={resolved.tokenName}
                  logoUrl={resolved.metadataImageUrl}
                  size="lg"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <BalanceTokenName
                      mint={resolved.mint}
                      name={resolved.tokenName}
                      named={resolved.isWellKnown || Boolean(resolved.tokenId)}
                      className="truncate text-field leading-5 text-primary"
                    />
                    {resolved.tokenId ? (
                      <Badge variant="outline" className="shrink-0">
                        {t("Shared.SharedComponents.sdpMintedToken")}
                      </Badge>
                    ) : null}
                    <UnknownMintBadge mint={balance.mint} issued={Boolean(resolved.tokenId)} />
                  </span>
                  <span className="block text-meta text-secondary tabular-nums">
                    {formatListTokenAmount(balance.uiAmount, locale)}
                  </span>
                </span>
                {usdValue === null ? null : (
                  <span className="shrink-0 text-body text-primary tabular-nums">
                    {formatCurrencyAmount(usdValue, locale)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function countLabel(t: Translate, key: string, count: number | null): string {
  return t(`${key}.${count === 1 ? "one" : "other"}` as MessageKey);
}

/**
 * How many ramp providers the organization has enabled. Null where the dashboard offers no
 * ramp provider (stable runs no Ramps), whose two reads are then skipped, or where access can't
 * be read.
 */
async function loadRampProviderCount(rampsOffered: boolean): Promise<number | null> {
  if (!rampsOffered) return null;
  const [providerAccess, enabledRampProviders] = await Promise.all([
    loadOrganizationProviderAccess(),
    getEnabledRampProviders(),
  ]);
  if (providerAccess === null) return null;
  return Object.values(
    filterEnabledRampProviderAccess(providerAccess.rampProviderAccess, enabledRampProviders)
  ).filter((access) => access.entitled && access.configured && access.enabled).length;
}

/**
 * The one-line census under the balance: contacts, open requests, active schedules and
 * enabled providers. Each count links to where it is managed; a core count that failed to load
 * reads "—" rather than a misleading zero, and providers drop out where no ramp provider is
 * offered or their availability can't be read at all.
 */
async function PaymentsSummaryLine({ apiClientPromise }: { apiClientPromise: ApiClientPromise }) {
  const [{ request }, t, projectId, rampsOffered] = await Promise.all([
    apiClientPromise,
    getTranslations(),
    requestProjectId(),
    isRampsEnabled(),
  ]);
  const trace = createTimedTrace("dashboard.payments.overview.summary");
  const [counterparties, requests, recurring, providerCount] = await trace.step(
    "fetch_summary_counts",
    () =>
      Promise.all([
        fetchCounterparties(request, { page: 1, pageSize: 1 }),
        fetchPaymentRequests(request, { pageSize: 1, status: "awaiting_payment" }),
        fetchRecurringPayments(request, t, { page: 1, pageSize: 1, status: "active" }),
        loadRampProviderCount(rampsOffered),
      ])
  );
  trace.log({
    ok: counterparties.ok || requests.ok || recurring.ok || providerCount !== null,
    requestCount: rampsOffered ? 4 : 3,
  });
  const base = "DashboardPayments.commandCenter.summary";
  const items = [
    {
      key: "contacts",
      href: PAYMENT_COMMAND_SUMMARY_DESTINATIONS.contacts,
      count: counterparties.ok ? counterparties.total : null,
    },
    {
      key: "openRequests",
      href: PAYMENT_COMMAND_SUMMARY_DESTINATIONS.openRequests,
      count: requests.ok ? requests.total : null,
    },
    {
      key: "schedules",
      href: PAYMENT_COMMAND_SUMMARY_DESTINATIONS.schedules,
      count: recurring.ok ? recurring.data.total : null,
    },
    ...(providerCount === null
      ? []
      : [
          {
            key: "providers",
            href: PAYMENT_COMMAND_SUMMARY_DESTINATIONS.providers,
            count: providerCount,
          },
        ]),
  ];
  return (
    <section
      className="mt-10 border-t border-border-default pt-6"
      data-payments-overview-section="summary"
    >
      {/* The counts read at 16px over their 13px words, on one baseline. */}
      <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-meta text-secondary">
        {items.map((item, index) => (
          <Fragment key={item.key}>
            {index > 0 ? (
              <span aria-hidden="true" className="text-tertiary">
                ·
              </span>
            ) : null}
            <Link
              href={projectHref(projectId, item.href)}
              className="transition-colors hover:text-primary"
            >
              <span className="text-field font-medium text-primary tabular-nums">
                {item.count ?? "—"}
              </span>{" "}
              {countLabel(t, `${base}.${item.key}`, item.count)}
            </Link>
          </Fragment>
        ))}
      </p>
    </section>
  );
}

function ActivityRow({
  href,
  name,
  detail,
  status,
  amount,
  mint,
  when,
}: {
  href: string;
  name: string;
  detail: string;
  status: { label: string; tone: StatusTone };
  amount: string | null;
  /** The lead amount's mint and whether the project issued it; null when the lead is fiat. */
  mint: { address: string; issued: boolean } | null;
  when: string | null;
}) {
  return (
    <li className="border-b border-border-subtle">
      {/* 61px rows, ruled beneath: a 14px line over a 13px line, 12px above and below. */}
      <Link
        href={href}
        className="-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-0.5 rounded-control px-2 py-3 transition-colors hover:bg-fill-subtle sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)_auto]"
      >
        <span className="col-start-1 row-start-1 min-w-0">
          <span className="block truncate text-body text-primary" title={name}>
            {name}
          </span>
          <span className="block truncate text-meta text-secondary" title={detail}>
            {detail}
          </span>
        </span>
        <StatusText
          tone={status.tone}
          className="col-start-1 row-start-2 truncate text-meta leading-5 sm:col-start-2 sm:row-start-1"
        >
          {status.label}
        </StatusText>
        <span className="col-start-2 row-start-1 min-w-0 text-right sm:col-start-3">
          <span className="flex items-center justify-end gap-1.5 text-body text-primary tabular-nums">
            {amount ?? "—"}
            {mint ? <UnknownMintBadge mint={mint.address} issued={mint.issued} /> : null}
          </span>
          {when ? <span className="block text-meta text-tertiary">{when}</span> : null}
        </span>
      </Link>
    </li>
  );
}

function ActivityList({
  rows,
  empty,
  unavailable,
  viewAll,
}: {
  rows: readonly Parameters<typeof ActivityRow>[0][] | null;
  /** The design's empty state: what would show here, and the one way on from it. */
  empty: { title: string; description: string; actionLabel: string };
  unavailable: string;
  viewAll: { href: string; label: string };
}) {
  if (rows !== null && rows.length === 0) {
    return (
      <ListEmptyState
        className="py-12"
        message={empty.title}
        description={empty.description}
        action={
          <Button asChild variant="outline">
            <Link href={viewAll.href}>{empty.actionLabel}</Link>
          </Button>
        }
      />
    );
  }
  return (
    <>
      {rows === null ? (
        <p className="py-8 text-body text-tertiary">{unavailable}</p>
      ) : (
        <ul>
          {rows.map((row) => (
            <ActivityRow key={row.href + row.name + (row.when ?? "")} {...row} />
          ))}
        </ul>
      )}
      <Button asChild variant="outline" size="sm" className="mt-6">
        <Link href={viewAll.href}>{viewAll.label}</Link>
      </Button>
    </>
  );
}

function walletName(
  walletsById: ReadonlyMap<string, PaymentsDashboardWallet>,
  custodyWalletId: string | null
): string | null {
  if (!custodyWalletId) return null;
  const wallet = walletsById.get(custodyWalletId);
  if (!wallet) return null;
  return wallet.label ?? shortenAddress(wallet.publicKey);
}

function transferRow(
  transfer: PaymentTransferSummary,
  context: {
    t: Translate;
    locale: string;
    timeZone: string;
    projectId: string;
    walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
    issuedTokenSymbolsByMint: Readonly<Record<string, string>>;
  }
): Parameters<typeof ActivityRow>[0] {
  const { t, locale, timeZone, projectId, walletsById, issuedTokenSymbolsByMint } = context;
  const counterparty = resolveCommandCenterCounterparty(transfer);
  const direction =
    transfer.direction === "inbound" || transfer.direction === "outbound"
      ? transfer.direction
      : undefined;
  // Every row leads with what moved through the wallet, so buys, sales and sends read alike;
  // a ramp's fiat side rides in the detail, and leads only while a buy's tokens are unknown.
  const isRamp = transfer.type === "onramp" || transfer.type === "offramp";
  const rampDirection: "inbound" | "outbound" =
    direction ?? (transfer.type === "onramp" ? "inbound" : "outbound");
  // A completed sale shows what the provider reports it paid, as its receipt does.
  const fiatSide = isRamp ? rampFiatSide(transfer) : null;
  const rampFiat = fiatSide
    ? { amount: fiatSide.amount, unit: fiatSide.currency.toUpperCase() }
    : null;
  const lead = transfer.amount
    ? {
        amount: transfer.amount,
        unit: resolveTransferTokenLabel(transfer.token, issuedTokenSymbolsByMint),
        direction: isRamp ? rampDirection : direction,
        kind: "token" as const,
      }
    : rampFiat && { ...rampFiat, direction: rampDirection, kind: "fiat" as const };
  const amount = lead
    ? formatSignedAmount(lead.amount, lead.direction, lead.unit, lead.kind, locale)
    : null;
  const fiat = rampFiat ? `${formatDecimalAmount(rampFiat.amount, locale)} ${rampFiat.unit}` : null;
  const wallet = walletName(walletsById, transfer.custodyWalletId);
  const kind = t(ACTIVITY_KIND_MESSAGE_KEYS[activityKind(transfer)]);
  const detail = [kind, wallet, transfer.amount ? fiat : null].filter(Boolean).join(" · ");
  return {
    href: projectHref(
      projectId,
      `/dashboard/payments/transactions?search=${encodeURIComponent(transfer.id)}`
    ),
    name: counterparty.length > 24 ? shortenAddress(counterparty) : counterparty,
    detail,
    status: {
      label: t(statusMessageKey(transfer.status)),
      tone: PAYMENT_STATUS_TONE[transfer.status],
    },
    amount,
    mint:
      transfer.amount && transfer.token
        ? { address: transfer.token, issued: transfer.token in issuedTokenSymbolsByMint }
        : null,
    when: formatElapsedShort(transfer.createdAt, locale, timeZone),
  };
}

function batchRow(
  batch: PaymentTransferBatch,
  recipients: readonly PaymentTransferRecipient[] | undefined,
  context: {
    t: Translate;
    locale: string;
    timeZone: string;
    projectId: string;
    walletsById: ReadonlyMap<string, PaymentsDashboardWallet>;
    issuedTokenSymbolsByMint: Readonly<Record<string, string>>;
  }
): Parameters<typeof ActivityRow>[0] {
  const { t, locale, timeZone, projectId, walletsById, issuedTokenSymbolsByMint } = context;
  const summary = summarizeBatch(batch, recipients);
  const wallet = walletName(walletsById, batch.sourceCustodyWalletId);
  const kind = t(ACTIVITY_KIND_MESSAGE_KEYS.batch);
  return {
    href: projectHref(projectId, PAYMENT_COMMAND_ACTIVITY_DESTINATIONS.batches),
    name:
      batch.externalId ??
      t("DashboardPayments.commandCenter.batchFallbackName", { id: batch.id.slice(-6) }),
    detail: wallet ? `${kind} · ${wallet}` : kind,
    status: { label: t(summary.key, summary.values), tone: summary.tone },
    amount: formatSignedAmount(
      batch.totalAmount ?? undefined,
      "outbound",
      resolveTransferTokenLabel(batch.token, issuedTokenSymbolsByMint),
      "token",
      locale
    ),
    mint:
      batch.totalAmount && batch.token
        ? { address: batch.token, issued: batch.token in issuedTokenSymbolsByMint }
        : null,
    when: formatElapsedShort(batch.createdAt, locale, timeZone),
  };
}

async function Activity({ apiClientPromise }: { apiClientPromise: ApiClientPromise }) {
  const [{ request }, t, locale, timeZone, projectId] = await Promise.all([
    apiClientPromise,
    getTranslations(),
    getRequestLocale(),
    getRequestTimeZone(),
    requestProjectId(),
  ]);
  const trace = createTimedTrace("dashboard.payments.overview.activity");
  const [transfers, batches, issuedTokenSymbols, wallets] = await Promise.all([
    trace.step("fetch_recent_transfers", () =>
      fetchPaymentTransfers(request, ACTIVITY_ROW_COUNT, {
        includeObserved: false,
        types: activityTransferTypes(isModuleInDeploymentReleaseChannel("ramps")),
      })
    ),
    trace.step("fetch_recent_batches", () => fetchTransferBatches(request, ACTIVITY_ROW_COUNT)),
    fetchIssuedTokenSymbolsWhenIssuanceEnabled(request),
    fetchPaymentsWallets(request, { view: "summary" }),
  ]);
  // Recipient counts turn "partially failed" into "1 of 8 failed". Best effort: a batch whose
  // recipients fail to load falls back to its own status.
  const recipientsByBatch = await trace.step("fetch_batch_recipients", () =>
    Promise.all(
      (batches.data ?? []).map((batch) => fetchTransferBatchRecipients(request, batch.id))
    )
  );
  trace.log({
    ok: transfers.ok || batches.ok,
    requestCount: 4 + recipientsByBatch.length,
    resultCount: (transfers.data?.length ?? 0) + (batches.data?.length ?? 0),
  });
  const context = {
    t,
    locale,
    timeZone,
    projectId,
    walletsById: new Map((wallets.data ?? []).map((wallet) => [wallet.id, wallet])),
    issuedTokenSymbolsByMint: Object.fromEntries(
      (issuedTokenSymbols.data ?? []).map((token) => [token.mintAddress, token.symbol])
    ),
  };
  const unavailable = t("DashboardPayments.commandCenter.activityUnavailable");

  return (
    <section className="min-w-0" data-payments-overview-section="activity">
      <PaymentsActivityPanels
        title={t("DashboardPayments.commandCenter.activity")}
        switchLabel={t("DashboardPayments.commandCenter.activity")}
        transfersLabel={t("DashboardPayments.commandCenter.transfers")}
        batchesLabel={t("DashboardPayments.commandCenter.batches")}
        transfers={
          <ActivityList
            rows={
              transfers.ok
                ? (transfers.data ?? []).map((transfer) => transferRow(transfer, context))
                : null
            }
            empty={{
              title: t("DashboardPayments.commandCenter.noTransfersTitle"),
              description: t("DashboardPayments.commandCenter.noTransfersDescription"),
              actionLabel: t("DashboardPayments.commandCenter.openTransactions"),
            }}
            unavailable={unavailable}
            viewAll={{
              href: projectHref(projectId, PAYMENT_COMMAND_ACTIVITY_DESTINATIONS.transfers),
              label: t("DashboardPayments.viewAllTransactions"),
            }}
          />
        }
        batches={
          <ActivityList
            rows={
              batches.ok
                ? (batches.data ?? []).map((batch, index) =>
                    batchRow(batch, recipientsByBatch[index]?.data, context)
                  )
                : null
            }
            empty={{
              title: t("DashboardPayments.commandCenter.noBatchesTitle"),
              description: t("DashboardPayments.commandCenter.noBatchesDescription"),
              actionLabel: t("DashboardPayments.commandCenter.openTransactions"),
            }}
            unavailable={unavailable}
            viewAll={{
              href: projectHref(projectId, PAYMENT_COMMAND_ACTIVITY_DESTINATIONS.batches),
              label: t("DashboardPayments.commandCenter.viewAllBatches"),
            }}
          />
        }
      />
    </section>
  );
}

export function PaymentsCommandCenter({
  apiClientPromise,
}: {
  apiClientPromise: ApiClientPromise;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-16" data-payments-command-center>
      <div className={dashboardOverviewColumnsClassName}>
        <div className="min-w-0">
          <Suspense fallback={<PaymentsBalanceSkeleton />}>
            <AvailableBalance apiClientPromise={apiClientPromise} />
          </Suspense>
          <Suspense fallback={<PaymentsSummarySkeleton />}>
            <PaymentsSummaryLine apiClientPromise={apiClientPromise} />
          </Suspense>
        </div>
        <MoveMoneyActions />
      </div>
      <Suspense fallback={<PaymentsActivitySkeleton />}>
        <Activity apiClientPromise={apiClientPromise} />
      </Suspense>
    </div>
  );
}
