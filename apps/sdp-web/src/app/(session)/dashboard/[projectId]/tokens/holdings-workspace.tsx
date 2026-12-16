"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { ArrowPagination } from "@sdp/ui/arrow-pagination";
import { Callout } from "@sdp/ui/callout";
import { cn } from "@sdp/ui/cn";
import { ListEmptyState } from "@sdp/ui/list-empty-state";
import { TableCell } from "@sdp/ui/table";
import { Table, TableBody, TableRow } from "@solana/design-system/table";
import Link from "next/link";
import {
  formatCurrencyAmount,
  resolveTransferTokenLabel,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { PAYMENTS_TABLE_CELL } from "@/app/(session)/dashboard/[projectId]/payments/payments-table";
import { PaymentsTableHeader } from "@/app/(session)/dashboard/[projectId]/payments/payments-table-header";
import { DashboardWorkspaceOverviewPanel } from "@/components/dashboard-workspace-panel";
import { TokenMark } from "@/components/token-mark";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { useLocale, useTranslations } from "@/i18n/provider";
import {
  useEarnReceiptTokens,
  useProjectEarnHoldings,
  withReceiptHoldingValues,
  withReceiptTokenNames,
} from "@/lib/earn-receipt-tokens";
import { formatListTokenAmount } from "@/lib/token-amount-format";
import { useProjectHref } from "@/lib/use-dashboard-project";
import { usePagedRows } from "@/lib/use-paged-rows";
import { tokenActivityHref } from "./holdings-links";
import { buildHoldingsRows, HOLDINGS_PAGE_SIZE } from "./holdings-rows";

/**
 * Every token an organization holds, a page at a time.
 *
 * The Overview lists the largest few; this is where its "View all holdings" link and token
 * count lead. It draws the Payments list table (13px cells, no card), and a page holds
 * `HOLDINGS_PAGE_SIZE` rows so a long tail of dust tokens never runs the page on.
 */
export function HoldingsWorkspace({
  balances,
  wallets,
  walletsUnavailable,
  issuedMints,
}: {
  balances: CustodyWalletTokenBalance[];
  /** The project's custody wallets, whose addresses tell its Earn positions apart. */
  wallets: readonly Pick<PaymentsDashboardWallet, "id" | "publicKey">[];
  /** The wallet read failed, so Earn receipt tokens cannot be valued. */
  walletsUnavailable: boolean;
  /** Mints of the tokens this project issued. */
  issuedMints: readonly string[];
}) {
  const t = useTranslations();
  const locale = useLocale();
  const href = useProjectHref();
  // Earn receipt tokens take their deposit-token value as on the Overview, so a holding priced
  // there is priced here, and shares and totals agree.
  const receiptHoldings = useProjectEarnHoldings(balances, wallets);
  const rows = buildHoldingsRows(
    receiptHoldings.size === 0 ? balances : withReceiptHoldingValues(balances, receiptHoldings)
  );
  const shown = usePagedRows(rows, HOLDINGS_PAGE_SIZE);
  const issued = new Set(issuedMints);

  // Balances carry their own symbols, so a token the catalogue has never heard of
  // is still named rather than falling back to a shortened mint.
  const symbolsByMint = withReceiptTokenNames(
    Object.fromEntries(balances.map((balance) => [balance.mint, balance.token])),
    useEarnReceiptTokens()
  );

  if (rows.length === 0) {
    return (
      <DashboardWorkspaceOverviewPanel>
        <ListEmptyState message={t("Shared.homeWorkspace.holdingsEmpty")} />
      </DashboardWorkspaceOverviewPanel>
    );
  }

  const columns = [
    { id: "token", label: t("Shared.homeWorkspace.holdingsToken") },
    { id: "amount", label: t("Shared.homeWorkspace.holdingsAmount"), className: "text-right" },
    {
      id: "share",
      label: t("Shared.homeWorkspace.holdingsShare"),
      className: "hidden text-right md:table-cell",
    },
    {
      id: "value",
      label: t("Shared.homeWorkspace.holdingsValue"),
      className: "hidden text-right sm:table-cell",
    },
  ];

  return (
    <DashboardWorkspaceOverviewPanel className="flex flex-col" data-holdings>
      {/* Without the wallets no receipt token can be valued: it reads Not priced and the
          shares leave it out, so say why rather than let the allocation look complete. */}
      {walletsUnavailable && rows.some((row) => row.usdValue === null) ? (
        <Callout variant="warning" className="mb-4">
          {t("Shared.homeWorkspace.holdingsReceiptValuesUnavailable")}
        </Callout>
      ) : null}
      <p className="mb-2 text-meta text-tertiary">
        {rows.length === 1
          ? t("Shared.homeWorkspace.holdingsCountSingle")
          : t("Shared.homeWorkspace.holdingsCount", { count: rows.length })}
      </p>
      <div className="overflow-x-auto -mx-3">
        <Table className="rounded-none border-0 [&_table]:table-fixed">
          <PaymentsTableHeader columns={columns} />
          <TableBody>
            {shown.rows.map((row) => {
              const symbol = resolveTransferTokenLabel(row.mint, symbolsByMint) ?? row.token;
              const value =
                row.usdValue === null
                  ? t("Shared.homeWorkspace.holdingsNotPriced")
                  : formatCurrencyAmount(row.usdValue, locale);
              return (
                <TableRow key={row.mint} data-holdings-row>
                  <TableCell className={cn(PAYMENTS_TABLE_CELL, "w-[44%] md:w-[40%]")}>
                    {/* The transactions table already filters by asset, so a holding's
                        history is a link into that filter rather than a second surface. */}
                    <Link
                      href={href(tokenActivityHref(row.mint))}
                      className="flex min-w-0 items-center gap-2 text-primary hover:underline"
                      title={row.mint}
                    >
                      <TokenMark mint={row.mint} symbol={symbol} size="sm" />
                      <span className="min-w-0 truncate">{symbol}</span>
                      <UnknownMintBadge mint={row.mint} issued={issued.has(row.mint)} />
                    </Link>
                  </TableCell>
                  <TableCell
                    className={cn(PAYMENTS_TABLE_CELL, "text-right text-primary tabular-nums")}
                  >
                    <span className="block truncate" title={row.uiAmount}>
                      {formatListTokenAmount(row.uiAmount, locale, symbol)}
                    </span>
                    {/* A phone drops the Value column; the value reads under the amount. */}
                    <span className="block truncate text-tertiary sm:hidden">{value}</span>
                  </TableCell>
                  <TableCell
                    className={cn(
                      PAYMENTS_TABLE_CELL,
                      "hidden text-right text-secondary tabular-nums md:table-cell"
                    )}
                  >
                    {/* Unpriced holdings are not part of the priced total, so they get an em
                        dash rather than 0%, which reads as worthless rather than unmeasured. */}
                    {row.sharePercent === null
                      ? t("Shared.homeWorkspace.holdingsShareUnmeasured")
                      : row.sharePercent > 0 && row.sharePercent < 1
                        ? t("Shared.homeWorkspace.holdingsShareBelowOne")
                        : t("Shared.homeWorkspace.holdingsSharePercent", {
                            percent: Math.round(row.sharePercent),
                          })}
                  </TableCell>
                  <TableCell
                    className={cn(
                      PAYMENTS_TABLE_CELL,
                      "hidden text-right tabular-nums sm:table-cell",
                      row.usdValue === null ? "text-tertiary" : "text-primary"
                    )}
                  >
                    {value}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {shown.pageCount > 1 ? (
        <ArrowPagination
          className="mt-4"
          page={shown.page}
          pageCount={shown.pageCount}
          summary={t("Shared.homeWorkspace.holdingsRange", {
            start: shown.start,
            end: shown.end,
            total: rows.length,
          })}
          onPageChange={shown.goToPage}
        />
      ) : null}
    </DashboardWorkspaceOverviewPanel>
  );
}
