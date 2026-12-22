"use client";

import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { StatusText } from "@sdp/ui/status-text";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@solana/design-system/table";
import Link from "next/link";
import {
  resolveTokenByMint,
  shortenAddress,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import {
  PAYMENTS_TABLE_CELL,
  PAYMENTS_TABLE_HEAD,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { DashboardIdentity } from "@/components/dashboard-identity";
import { DASHBOARD_TABLE_ROW_LINK } from "@/components/dashboard-table-row-link";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useTimeZone } from "@/i18n/time-zone";
import { formatDateTime } from "@/lib/date-format";
import { transactionHref } from "@/lib/payments-routes";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { scopedHref } from "./activity-scope";
import { useTransactionFilters } from "./transaction-filters-context";
import { kindLabel, useTransactionStatus } from "./transaction-status";
import { transactionWalletTarget, walletLabelOf } from "./transaction-wallet";
import type { TransactionsPageResult } from "./transactions-page.data";
import { useCursorPagination } from "./use-cursor-pagination";

export function TransactionsResults({
  result,
  issuedTokensByMint,
  counterpartyNames,
  showModule,
  updating = false,
}: {
  result: TransactionsPageResult;
  showModule: boolean;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  counterpartyNames: ReadonlyMap<string, string>;
  /** SDP is still recording deposits, so the page may grow: never a final empty state. */
  updating?: boolean;
}) {
  const t = useTranslations();
  const { filters, pending, navigate } = useTransactionFilters();
  const pagination = useCursorPagination(filters, result.nextCursor, navigate);
  if (result.transactions.length === 0) {
    return (
      <ListEmptyState
        message={t(
          updating
            ? "DashboardPayments.transactions.updatingActivity"
            : "DashboardPayments.transactions.noTransactionsFound"
        )}
      />
    );
  }
  return (
    <section className="flex min-w-0 flex-1 flex-col" aria-busy={pending}>
      {updating ? (
        <p className="mb-2 text-meta text-tertiary" role="status">
          {t("DashboardPayments.transactions.updatingActivity")}
        </p>
      ) : null}
      <TransactionsTable
        showModule={showModule}
        scope={filters.scope}
        transactions={result.transactions}
        issuedTokensByMint={issuedTokensByMint}
        counterpartyNames={counterpartyNames}
      />
      <ArrowPagination
        className="mt-4"
        page={pagination.page}
        pageCount={pagination.pageCount}
        disabled={pending}
        onPageChange={pagination.goToPage}
      />
    </section>
  );
}

/** Global Activity separates the module from the movement. Other lists keep their contact. */
function activityLabels(
  t: ReturnType<typeof useTranslations>,
  transaction: UnifiedTransaction,
  showModule: boolean,
  counterpartyNames: ReadonlyMap<string, string>,
  wallet: string | null
) {
  const walletTarget = transactionWalletTarget(transaction);
  const walletLink =
    wallet && walletTarget ? (
      <DashboardIdentity target={walletTarget} copyAddress={transaction.activityWallet?.address}>
        {wallet}
      </DashboardIdentity>
    ) : (
      wallet
    );
  if (showModule) {
    const movement =
      transaction.module === "earn"
        ? t(
            transaction.kind === "deposit"
              ? "DashboardEarn.activity.deposit"
              : "DashboardEarn.activity.withdrawal"
          )
        : kindLabel(t, transaction);
    const detail = t(`DashboardPayments.transactions.modules.${transaction.module}`);
    return {
      movement,
      detail,
      walletLink,
      detailLink: detail,
      mobileParty: walletLink,
    };
  }
  const { counterpartyId } = transaction;
  const contact =
    counterpartyId === null
      ? null
      : (counterpartyNames.get(counterpartyId) ?? shortenAddress(counterpartyId));
  const detailLink =
    counterpartyId && contact ? (
      <DashboardIdentity target={{ kind: "contact", id: counterpartyId }}>
        {contact}
      </DashboardIdentity>
    ) : (
      contact
    );
  return {
    walletLink,
    detailLink,
    movement: kindLabel(t, transaction),
    detail: contact,
    mobileParty: detailLink ?? walletLink,
  };
}

/**
 * Transactions as the ledger lists them, one row each, every row opening its transaction page.
 * The Transactions page and Home's Recent activity draw the same rows.
 */
export function TransactionsTable({
  scope,
  showModule = false,
  transactions,
  issuedTokensByMint,
  receiptTokenMints,
  counterpartyNames,
}: {
  /** Global Activity distinguishes movements with the same name across modules. */
  showModule?: boolean;
  scope?: import("@sdp/types/unified-transactions").ActivityScope;
  transactions: readonly UnifiedTransaction[];
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  /** Earn receipt tokens the surface already knows (a wallet's own holdings): never marked unknown. */
  receiptTokenMints?: ReadonlySet<string>;
  counterpartyNames: ReadonlyMap<string, string>;
}) {
  const locale = useLocale();
  const timeZone = useTimeZone();
  const t = useTranslations();
  const href = useProjectHref();
  const statusOf = useTransactionStatus();
  return (
    <div className="overflow-x-auto -ml-3 md:-mx-3">
      <Table className="rounded-none border-0 max-md:[&_table]:table-fixed max-md:[&_td]:px-1.5 max-md:[&_th]:px-1.5 md:min-w-[47.5rem]">
        <TableHeader>
          <TableRow>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "max-md:w-[25%]")}>
              {t("DashboardPayments.transactions.status")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "max-md:w-[47%]")}>
              {showModule
                ? t("DashboardEarn.activity.movement")
                : t("DashboardPayments.transactions.type")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "text-right")}>
              {t("DashboardPayments.transactions.amount")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "hidden md:table-cell")}>
              {showModule
                ? t("DashboardPayments.transactions.type")
                : t("DashboardPayments.transactions.contact")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "hidden md:table-cell")}>
              {t("DashboardPayments.transactions.wallet")}
            </TableHead>
            <TableHead className={cn(PAYMENTS_TABLE_HEAD, "hidden md:table-cell")}>
              {t("DashboardPayments.transactions.created")}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {transactions.map((transaction) => {
            const status = statusOf(transaction);
            const resolved =
              transaction.token === null
                ? null
                : resolveTokenByMint(transaction.token, issuedTokensByMint);
            const token = resolved?.tokenName ?? null;
            const wallet = walletLabelOf(transaction);
            const { movement, detail, mobileParty, detailLink, walletLink } = activityLabels(
              t,
              transaction,
              showModule,
              counterpartyNames,
              wallet
            );
            return (
              <TableRow
                key={`${transaction.module}:${transaction.id}`}
                className={DASHBOARD_TABLE_ROW_LINK.row}
              >
                <TableCell className={PAYMENTS_TABLE_CELL}>
                  <StatusText tone={status.tone} className="text-meta leading-5">
                    {status.label}
                  </StatusText>
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    "whitespace-normal text-secondary md:whitespace-nowrap"
                  )}
                >
                  <Link
                    className={DASHBOARD_TABLE_ROW_LINK.link}
                    prefetch={false}
                    href={href(
                      scopedHref(transactionHref(transaction.id), scope ?? "organization")
                    )}
                  >
                    {movement}
                  </Link>
                  {/* Keep both module and wallet visible when their columns collapse. */}
                  {showModule && detail ? (
                    <span className="block wrap-anywhere text-meta text-secondary md:hidden">
                      {detail}
                    </span>
                  ) : null}
                  {mobileParty ? (
                    <span className="block wrap-anywhere text-meta text-tertiary md:hidden">
                      {mobileParty}
                    </span>
                  ) : null}
                  <span className="block text-meta text-tertiary md:hidden">
                    {formatDateTime(locale, timeZone, transaction.createdAt)}
                  </span>
                </TableCell>
                <TableCell
                  className={cn(PAYMENTS_TABLE_CELL, "text-right whitespace-nowrap tabular-nums")}
                >
                  {transaction.amount === null ? (
                    <span className="text-tertiary">—</span>
                  ) : (
                    <span className="inline-flex max-w-full items-center justify-end gap-1.5 max-md:wrap-anywhere max-md:whitespace-normal">
                      <span>
                        <span className="font-medium text-primary">
                          {formatListTokenAmount(transaction.amount, locale)}
                        </span>
                        {token === null ? null : (
                          <span className="text-secondary max-md:block">
                            {" "}
                            {resolved?.tokenId ? (
                              <DashboardIdentity target={{ kind: "token", id: resolved.tokenId }}>
                                {token}
                              </DashboardIdentity>
                            ) : (
                              token
                            )}
                          </span>
                        )}
                      </span>
                      {/* Two mints can share a symbol: mark the one that isn't well known. */}
                      <UnknownMintBadge
                        className="relative z-10"
                        mint={transaction.token}
                        issued={Boolean(resolved?.tokenId)}
                        receiptToken={Boolean(
                          transaction.token && receiptTokenMints?.has(transaction.token)
                        )}
                      />
                    </span>
                  )}
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    "hidden max-w-48 truncate text-primary md:table-cell"
                  )}
                  title={detail ?? undefined}
                >
                  {detailLink ?? <span className="text-tertiary">—</span>}
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    "hidden max-w-44 truncate text-secondary md:table-cell"
                  )}
                  title={transaction.activityWallet ? undefined : (wallet ?? undefined)}
                >
                  {walletLink ?? <span className="text-tertiary">—</span>}
                </TableCell>
                <TableCell
                  className={cn(
                    PAYMENTS_TABLE_CELL,
                    "hidden whitespace-nowrap text-secondary md:table-cell"
                  )}
                >
                  {formatDateTime(locale, timeZone, transaction.createdAt)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
