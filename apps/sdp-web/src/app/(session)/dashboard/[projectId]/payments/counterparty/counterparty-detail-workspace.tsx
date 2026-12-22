"use client";

import { addDecimalAmounts, isDecimalString } from "@sdp/solana/amount";
import type { Counterparty, CounterpartyAccount } from "@sdp/types/counterparties";
import type { PaymentTransferSummary } from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { Button } from "@sdp/ui/button";
import { DetailList, DetailRow } from "@sdp/ui/detail-list";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
  resolveTransferTokenLabel,
  shortenAddress,
  statusMessageKey,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import {
  formatDecimalAmount,
  isInboundTransfer,
  PAYMENT_STATUS_TONE,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-presentation";
import { WalletMetadataCopyButton } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-address-copy-button";
import { DashboardIdentity } from "@/components/dashboard-identity";
import { DashboardPageTitle } from "@/components/dashboard-page-title";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { useCanWrite } from "@/contexts/dashboard-workspace-context";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { paymentsActivityHref } from "@/lib/payments-routes";
import { formatExactAmount } from "@/lib/token-amount-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { AddExternalAccountDialog } from "./add-external-account-dialog";
import { SETTLED_PAYOUT_STATUSES } from "./counterparty-detail.data";
import { CounterpartyProviderAccounts } from "./counterparty-provider-accounts";
import { TransferDetailModal } from "./counterparty-transactions";
import { DeleteCounterpartyDialog } from "./delete-counterparty-dialog";
import { useCounterpartyProviderAccounts } from "./use-counterparty-provider-accounts";

type Translate = ReturnType<typeof useTranslations>;

interface CounterpartyDetailWorkspaceProps {
  counterparty: Counterparty;
  initialAccounts: CounterpartyAccount[];
  /** How many addresses the contact has saved; more than `initialAccounts` when cut short. */
  accountsTotal?: number;
  /** True when the addresses could not be read: none loaded is not none saved. */
  accountsFailed?: boolean;
  /** The latest transfers, for the Payments block. */
  initialTransfers: PaymentTransferSummary[];
  /** True when the transfers could not be read: the history is unknown, not empty. */
  transfersFailed?: boolean;
  /** The contact's settled outbound payouts, newest first, for Last paid and Paid so far. */
  payouts: PaymentTransferSummary[];
  /** How many payouts the contact has in all; more than `payouts` when the read was capped. */
  payoutsTotal?: number;
  /** True when the payouts could not all be read. */
  payoutsFailed?: boolean;
  /** Whether provider-owned fiat accounts are available in this deployment. */
  rampsEnabled: boolean;
}

/** The design shows the latest three payments; Transactions has the rest. */
const RECENT_PAYMENTS = 3;

const SETTLED_STATUSES = new Set(SETTLED_PAYOUT_STATUSES);

function isInbound(transfer: PaymentTransferSummary): boolean {
  return transfer.type === "onramp" || transfer.direction === "inbound";
}

/**
 * What has been paid to the contact, read from the payouts the page loaded: the settled
 * outbound ones (the read asks for only those; this holds to it), their totals per token (added
 * as decimal strings, so no float rounding), and when the latest went out.
 */
function summarizePayouts(transfers: PaymentTransferSummary[]) {
  const payouts = transfers.filter(
    (transfer) => SETTLED_STATUSES.has(transfer.status) && !isInbound(transfer)
  );
  const totals = new Map<string, string>();
  let lastPaidAtMs: number | undefined;
  for (const transfer of payouts) {
    if (transfer.createdAt !== undefined) {
      const createdAtMs = parseStoredTimestamp(transfer.createdAt);
      if (
        Number.isFinite(createdAtMs) &&
        (lastPaidAtMs === undefined || createdAtMs > lastPaidAtMs)
      ) {
        lastPaidAtMs = createdAtMs;
      }
    }

    const token = resolveTransferTokenLabel(transfer.token);
    const amount = transfer.amount?.trim();
    if (token === undefined || amount === undefined || !isDecimalString(amount)) continue;
    const total = totals.get(token);
    totals.set(token, total === undefined ? amount : addDecimalAmounts(total, amount));
  }
  return { count: payouts.length, totals, lastPaidAtMs };
}

const DAY_MS = 86_400_000;

/**
 * When the latest payment went out, in days as the design reads it ("2 days ago", "yesterday");
 * past a month the date says it better.
 */
function lastPaidLabel(timestampMs: number, locale: string, timeZone: string): string | null {
  const days = Math.round((timestampMs - Date.now()) / DAY_MS);
  if (Math.abs(days) > 30) return formatDate(locale, timeZone, timestampMs);
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
}

function paidSoFarLabel(
  summary: ReturnType<typeof summarizePayouts>,
  partial: boolean,
  locale: string,
  t: Translate
): string {
  const payments =
    summary.count === 1
      ? t("DashboardPayments.counterparty.detail.paymentCountOne")
      : t("DashboardPayments.counterparty.detail.paymentCountOther", { count: summary.count });
  if (summary.totals.size > 2 || summary.totals.size === 0) {
    return partial
      ? t("DashboardPayments.counterparty.detail.paidInTokensPartial", {
          payments,
          count: summary.totals.size,
        })
      : t("DashboardPayments.counterparty.detail.paidInTokens", {
          payments,
          count: summary.totals.size,
        });
  }
  const amounts = [...summary.totals]
    .map(([token, total]) => `${formatDecimalAmount(total, locale)} ${token}`)
    .join(", ");
  return partial
    ? t("DashboardPayments.counterparty.detail.paidSummaryPartial", { amounts, payments })
    : t("DashboardPayments.counterparty.detail.paidSummary", { amounts, payments });
}

/**
 * A titled block of the page: an 18px heading with the block's one action at its right, 16px
 * to the body, 64px from the block above (40 plus the page's 24px rhythm; 16 on a phone). The
 * action keeps the design's 30px control, pulled into the heading's 24px line.
 */
function DetailBlock({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  // 24px between blocks plus 30 here: the design's 54 from the rows above to the heading.
  return (
    <section className="flex flex-col gap-4 pt-4 md:pt-7.5">
      <div className="flex flex-wrap items-center justify-between gap-4 [&>a]:-my-1 [&>a]:[--button-height-md:1.875rem] [&>button]:-my-1 [&>button]:[--button-height-md:1.875rem]">
        <h2 className="text-subheading font-medium text-primary">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function ContactRecord({
  counterparty,
  payouts,
  payoutsTotal,
  payoutsFailed,
}: {
  counterparty: Counterparty;
  payouts: PaymentTransferSummary[];
  payoutsTotal: number;
  payoutsFailed: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const summary = summarizePayouts(payouts);
  // Only the latest payouts were read (the cap, or a later page failed): older ones are not in
  // the total.
  const partial = payoutsTotal > payouts.length;
  // With nothing read, a failed read is not "never paid".
  const notPaid = (unpaid: string) => (
    <span className="text-tertiary">
      {payoutsFailed ? t("DashboardPayments.counterparty.detail.paymentsNotLoaded") : unpaid}
    </span>
  );
  return (
    <section className="grid gap-x-6 md:grid-cols-2">
      <DetailList>
        <DetailRow label={t("DashboardPayments.counterparty.type")}>
          {counterparty.entityType === "individual"
            ? t("DashboardPayments.counterparty.individual")
            : t("DashboardPayments.counterparty.business")}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.counterparty.externalId")}>
          {counterparty.externalId === null ? (
            <span className="text-tertiary">
              {t("DashboardPayments.counterparty.detail.notSet")}
            </span>
          ) : (
            <span title={counterparty.externalId}>{counterparty.externalId}</span>
          )}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.counterparty.createdLabel")}>
          {formatDate(locale, timeZone, counterparty.createdAt)}
        </DetailRow>
      </DetailList>
      <DetailList>
        <DetailRow label={t("DashboardPayments.counterparty.detail.status")}>
          {counterparty.status === "active" ? (
            <StatusText tone="positive">
              {t("DashboardPayments.counterparty.detail.statusActive")}
            </StatusText>
          ) : (
            <StatusText tone="neutral">
              {t("DashboardPayments.counterparty.detail.statusArchived")}
            </StatusText>
          )}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.counterparty.detail.lastPaid")}>
          {summary.lastPaidAtMs === undefined ? (
            notPaid(
              t(
                summary.count === 0
                  ? "DashboardPayments.counterparty.detail.neverPaid"
                  : "DashboardPayments.counterparty.detail.paymentsNotLoaded"
              )
            )
          ) : (
            <span title={formatDateTime(locale, timeZone, summary.lastPaidAtMs) ?? undefined}>
              {lastPaidLabel(summary.lastPaidAtMs, locale, timeZone)}
            </span>
          )}
        </DetailRow>
        <DetailRow label={t("DashboardPayments.counterparty.detail.paidSoFar")}>
          {summary.count === 0
            ? notPaid(t("DashboardPayments.counterparty.detail.nothingPaidYet"))
            : paidSoFarLabel(summary, partial, locale, t)}
        </DetailRow>
      </DetailList>
    </section>
  );
}

function AddressesTable({ accounts }: { accounts: CounterpartyAccount[] }) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <div className="overflow-x-auto -mx-3">
      <Table className="min-w-[35rem] table-fixed rounded-none border-0">
        <colgroup>
          <col className="w-[38%]" />
          <col className="w-[38%]" />
          <col className="w-[24%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>{t("DashboardPayments.counterparty.detail.addressName")}</TableHead>
            <TableHead>{t("DashboardPayments.counterparty.detail.address")}</TableHead>
            <TableHead>{t("DashboardPayments.counterparty.detail.added")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {accounts.map((account) => (
            <TableRow key={account.id}>
              <TableCell className="truncate text-body text-primary">
                {account.label === null
                  ? t("DashboardPayments.counterparty.detail.unnamedAddress")
                  : account.label}
              </TableCell>
              <TableCell className="text-body text-secondary">
                <span className="inline-flex max-w-full items-center gap-1.5">
                  <span className="truncate tabular-nums" title={account.details.address}>
                    <DashboardIdentity
                      target={{ kind: "address", address: account.details.address }}
                    >
                      {shortenAddress(account.details.address)}
                    </DashboardIdentity>
                  </span>
                  <WalletMetadataCopyButton
                    value={account.details.address}
                    label={t("DashboardPayments.counterparty.address")}
                  />
                </span>
              </TableCell>
              <TableCell className="text-body whitespace-nowrap text-secondary tabular-nums">
                {formatDate(locale, timeZone, account.createdAt)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * The saved addresses, or why there are none. A failed read offers a retry rather than say none
 * are saved; a capped one says how many of them it shows.
 */
function SavedAddresses({
  accounts,
  read,
  addAddressButton,
}: {
  accounts: CounterpartyAccount[];
  /** How many saved addresses the page read of how many there are; null when the read failed. */
  read: { count: number; total: number } | null;
  addAddressButton: ReactNode;
}) {
  const t = useTranslations();
  const router = useRouter();
  if (accounts.length === 0 && read === null) {
    return (
      <ListEmptyState
        message={t("DashboardPayments.counterparty.detail.addressesLoadFailed")}
        description={t("DashboardPayments.counterparty.detail.addressesLoadFailedDescription")}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => router.refresh()}>
            {t("Shared.SharedComponents.retry")}
          </Button>
        }
      />
    );
  }
  if (accounts.length === 0) {
    return (
      <ListEmptyState
        message={t("DashboardPayments.counterparty.detail.noAddresses")}
        action={addAddressButton}
      />
    );
  }
  let notice: string | null = null;
  if (read === null) {
    // The read failed and the user has added one since: the rest are still unread.
    notice = t("DashboardPayments.counterparty.detail.addressesLoadFailed");
  } else if (read.total > read.count) {
    notice = t("DashboardPayments.counterparty.detail.addressesCapped", read);
  }
  return (
    <>
      <AddressesTable accounts={accounts} />
      {notice === null ? null : <p className="text-meta text-tertiary">{notice}</p>}
    </>
  );
}

function PaymentAmount({ transfer }: { transfer: PaymentTransferSummary }) {
  const t = useTranslations();
  const locale = useLocale();
  // A buy and a sale of the same size would otherwise read the same.
  const sign = isInboundTransfer(transfer) ? "+" : "−";
  if (transfer.amount) {
    const token = resolveTransferTokenLabel(transfer.token);
    return (
      <>
        <span className="font-medium text-primary">
          {sign}
          {formatDecimalAmount(transfer.amount, locale)}
        </span>
        {token === undefined ? null : <span className="text-secondary"> {token}</span>}
      </>
    );
  }
  if (transfer.fiatAmount && transfer.fiatCurrency) {
    return (
      <>
        <span className="font-medium text-primary">
          {sign}
          {formatExactAmount(transfer.fiatAmount, locale)}
        </span>
        <span className="text-secondary"> {transfer.fiatCurrency.toUpperCase()}</span>
      </>
    );
  }
  return (
    <span className="text-tertiary">
      {transfer.status === "awaiting_payment"
        ? t("DashboardPayments.counterparty.detail.notSent")
        : "—"}
    </span>
  );
}

function PaymentsTable({
  transfers,
  onSelect,
}: {
  transfers: PaymentTransferSummary[];
  onSelect: (transfer: PaymentTransferSummary) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const timeZone = useTimeZone();
  return (
    <div className="overflow-x-auto -mx-3">
      <Table className="min-w-[45rem] table-fixed rounded-none border-0">
        <colgroup>
          <col className="w-[18%]" />
          <col className="w-[22%]" />
          <col className="w-[18%]" />
          <col className="w-[20%]" />
          <col className="w-[22%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>{t("DashboardPayments.counterparty.detail.status")}</TableHead>
            <TableHead>{t("DashboardPayments.counterparty.detail.transaction")}</TableHead>
            <TableHead className="text-right">
              {t("DashboardPayments.counterparty.detail.amount")}
            </TableHead>
            <TableHead>{t("DashboardPayments.counterparty.detail.wallet")}</TableHead>
            <TableHead>{t("DashboardPayments.counterparty.detail.created")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {transfers.map((transfer) => {
            const wallet = isInbound(transfer) ? transfer.destination : transfer.source;
            return (
              <TableRow
                key={transfer.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (event.target instanceof Element && event.target.closest("a,button")) return;
                  onSelect(transfer);
                }}
              >
                <TableCell className="text-body whitespace-nowrap">
                  <StatusText tone={PAYMENT_STATUS_TONE[transfer.status]}>
                    {t(statusMessageKey(transfer.status))}
                  </StatusText>
                </TableCell>
                <TableCell className="truncate text-body text-secondary tabular-nums">
                  <button
                    type="button"
                    className="max-w-full truncate text-left focus-visible:underline focus-visible:outline-none"
                    title={transfer.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(transfer);
                    }}
                  >
                    {shortenAddress(transfer.id)}
                  </button>
                </TableCell>
                <TableCell className="text-right text-body whitespace-nowrap tabular-nums">
                  <PaymentAmount transfer={transfer} />
                </TableCell>
                <TableCell className="truncate text-body text-secondary tabular-nums">
                  {wallet ? (
                    <span title={wallet}>
                      <DashboardIdentity
                        target={
                          transfer.custodyWalletId
                            ? { kind: "wallet", id: transfer.custodyWalletId }
                            : { kind: "address", address: wallet }
                        }
                        copyAddress={wallet}
                      >
                        {shortenAddress(wallet)}
                      </DashboardIdentity>
                    </span>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell className="text-body whitespace-nowrap text-secondary">
                  {formatDateTime(locale, timeZone, transfer.createdAt)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * The latest payments, or why there are none: a failed read offers a retry rather than claim
 * the contact was never paid.
 */
function RecentPayments({
  transfers,
  failed,
  onSelect,
}: {
  transfers: PaymentTransferSummary[];
  failed: boolean;
  onSelect: (transfer: PaymentTransferSummary) => void;
}) {
  const t = useTranslations();
  const router = useRouter();
  if (transfers.length > 0) return <PaymentsTable transfers={transfers} onSelect={onSelect} />;
  if (failed) {
    return (
      <ListEmptyState
        message={t("DashboardPayments.counterparty.detail.paymentsLoadFailed")}
        description={t("DashboardPayments.counterparty.detail.paymentsLoadFailedDescription")}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => router.refresh()}>
            {t("Shared.SharedComponents.retry")}
          </Button>
        }
      />
    );
  }
  return <ListEmptyState message={t("DashboardPayments.counterparty.detail.noPayments")} />;
}

/**
 * A contact's page, as the design lays it out: the record (type, external ID, created; status,
 * last paid, paid so far), the saved Solana addresses, the accounts payment providers hold for
 * the contact, the latest payments, what the page does not keep, and Delete. The header titles
 * the page with the contact's name and offers Pay.
 */
export function CounterpartyDetailWorkspace({
  counterparty,
  initialAccounts,
  accountsTotal = initialAccounts.length,
  accountsFailed = false,
  initialTransfers,
  transfersFailed = false,
  payouts,
  payoutsTotal = payouts.length,
  payoutsFailed = false,
  rampsEnabled,
}: CounterpartyDetailWorkspaceProps) {
  const t = useTranslations();
  const router = useRouter();
  const href = useProjectHref();
  const providerAccounts = useCounterpartyProviderAccounts(counterparty.id, {
    enabled: rampsEnabled,
  });
  // Addresses added here since the page loaded. The list follows the page's read, so a Retry
  // or other refresh shows what it loaded; an added address the read now holds is shown once.
  const [added, setAdded] = useState<CounterpartyAccount[]>([]);
  const accounts = [
    ...added.filter((account) => !initialAccounts.some((loaded) => loaded.id === account.id)),
    ...initialAccounts,
  ];
  const [addOpen, setAddOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [selectedTransfer, setSelectedTransfer] = useState<PaymentTransferSummary | null>(null);
  const recentTransfers = initialTransfers.slice(0, RECENT_PAYMENTS);
  const canWrite = useCanWrite();

  async function confirmDelete() {
    const result = await dashboardFetch(
      `/api/dashboard/counterparty/${encodeURIComponent(counterparty.id)}`,
      { method: "DELETE" }
    );
    if (!result.ok) {
      toast.error(result.error, { position: "bottom-right" });
      return;
    }
    toast.success(t("DashboardPayments.counterparty.deleted", { name: counterparty.displayName }), {
      position: "bottom-right",
    });
    router.push(href("/dashboard/payments/counterparty"));
  }

  const addAddressButton = canWrite ? (
    <Button type="button" variant="outline" size="sm" onClick={() => setAddOpen(true)}>
      {t("DashboardPayments.counterparty.detail.addAddress")}
    </Button>
  ) : null;

  return (
    <DashboardWorkspaceOverviewPanel>
      <DashboardPageTitle title={counterparty.displayName} />
      <div className="flex flex-col gap-6" data-counterparty-detail>
        <ContactRecord
          counterparty={counterparty}
          payouts={payouts}
          payoutsTotal={payoutsTotal}
          payoutsFailed={payoutsFailed}
        />

        <DetailBlock
          title={t("DashboardPayments.counterparty.detail.addresses")}
          // The empty state holds the add button; a failed read's holds a retry instead.
          aside={accounts.length === 0 && !accountsFailed ? undefined : addAddressButton}
        >
          <SavedAddresses
            accounts={accounts}
            read={accountsFailed ? null : { count: initialAccounts.length, total: accountsTotal }}
            addAddressButton={addAddressButton}
          />
        </DetailBlock>

        {rampsEnabled ? (
          <DetailBlock title={t("DashboardPayments.counterparty.detail.providerAccounts")}>
            <CounterpartyProviderAccounts
              accounts={providerAccounts.data}
              error={providerAccounts.error}
            />
          </DetailBlock>
        ) : null}

        <DetailBlock
          title={t("DashboardPayments.counterparty.detail.payments")}
          aside={
            recentTransfers.length === 0 ? undefined : (
              <Button asChild variant="outline" size="sm">
                <Link href={href(paymentsActivityHref({ counterpartyId: counterparty.id }))}>
                  {t("DashboardPayments.counterparty.detail.seeAllInTransactions")}
                </Link>
              </Button>
            )
          }
        >
          <RecentPayments
            transfers={recentTransfers}
            failed={transfersFailed}
            onSelect={setSelectedTransfer}
          />
        </DetailBlock>

        {canWrite ? (
          <div className="pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="border-error-border text-error [--button-height-md:1.875rem] hover:bg-error-bg hover:text-error"
              onClick={() => setDeleteOpen(true)}
            >
              {t("DashboardPayments.counterparty.detail.delete")}
            </Button>
          </div>
        ) : null}
      </div>

      <AddExternalAccountDialog
        isOpen={addOpen}
        counterpartyId={counterparty.id}
        onAdded={(account) => setAdded((prev) => [account, ...prev])}
        onClose={() => setAddOpen(false)}
      />

      <DeleteCounterpartyDialog
        isOpen={deleteOpen}
        displayName={counterparty.displayName}
        onConfirm={confirmDelete}
        onClose={() => setDeleteOpen(false)}
      />

      {selectedTransfer === null ? null : (
        <TransferDetailModal
          key={selectedTransfer.id}
          transfer={selectedTransfer}
          counterpartyName={counterparty.displayName}
          onClose={() => setSelectedTransfer(null)}
        />
      )}
    </DashboardWorkspaceOverviewPanel>
  );
}
