"use client";

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { motion } from "motion/react";
import {
  formatCurrencyAmount,
  isHeldBalance,
  resolveTransferTokenLabel,
  resolveUsdBalanceValue,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { UnknownMintBadge } from "@/components/unknown-mint-badge";
import { useLocale, useTranslations } from "@/i18n/provider";
import { useEarnReceiptTokens, withReceiptTokenNames } from "@/lib/earn-receipt-tokens";
import { formatListTokenAmount } from "@/lib/token-amount-format";

interface BreakdownRow {
  mint: string;
  token: string;
  issued: boolean;
  /** The balance as a decimal string, formatted by the dashboard's two-place rule. */
  amount: string;
  usdValue: number | null;
}

/**
 * @param wallet - The selected wallet.
 * @param issuedTokenSymbolsByMint - The project's issued tokens' symbols, by mint.
 * @param receiptTokens - SDP's Earn receipt-token names, by mint; they name a receipt token over
 * whatever symbol (or bare mint) its balance reports.
 */
function breakdownRows(
  wallet: PaymentsDashboardWallet,
  issuedTokenSymbolsByMint: Readonly<Record<string, string>>,
  receiptTokens: ReadonlyMap<string, string>
): BreakdownRow[] {
  const rows = (wallet.balances ?? []).flatMap((balance) => {
    if (!isHeldBalance(balance)) {
      return [];
    }
    return [
      {
        mint: balance.mint,
        token:
          resolveTransferTokenLabel(
            balance.mint,
            withReceiptTokenNames({ [balance.mint]: balance.token }, receiptTokens)
          ) ?? balance.mint,
        issued: balance.mint in issuedTokenSymbolsByMint,
        amount: balance.uiAmount,
        usdValue: resolveUsdBalanceValue(balance),
      },
    ];
  });
  return rows.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
}

function formatTwoDecimals(value: number, locale: string): string {
  return value.toLocaleString(locale, { maximumFractionDigits: 2 });
}

export function WalletAssetBreakdown({
  wallet,
  issuedTokenSymbolsByMint,
}: {
  wallet: PaymentsDashboardWallet;
  issuedTokenSymbolsByMint: Readonly<Record<string, string>>;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const rows = breakdownRows(wallet, issuedTokenSymbolsByMint, useEarnReceiptTokens());
  if (rows.length === 0) {
    return null;
  }

  const totalUsd = rows.reduce((sum, row) => sum + (row.usdValue ?? 0), 0);

  return (
    <motion.div
      key={wallet.id}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: "easeOut" }}
      className="space-y-5 pt-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-medium tracking-tight text-primary">
          {t("DashboardPayments.ramps.assetBreakdown")}
        </h2>
        {totalUsd > 0 ? (
          <p className="text-sm text-tertiary">
            {t("DashboardPayments.ramps.total", { amount: formatCurrencyAmount(totalUsd, locale) })}
          </p>
        ) : null}
      </div>
      <div className="space-y-6">
        {rows.map((row, index) => {
          const shareValue =
            row.usdValue !== null && totalUsd > 0 ? (row.usdValue / totalUsd) * 100 : null;
          return (
            <motion.div
              key={row.mint}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, ease: "easeOut", delay: index * 0.06 }}
            >
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 items-baseline gap-2">
                  <p className="text-base font-medium text-primary">{row.token}</p>
                  <UnknownMintBadge mint={row.mint} issued={row.issued} className="self-center" />
                  {row.usdValue !== null ? (
                    <p className="text-sm text-tertiary">
                      {formatCurrencyAmount(row.usdValue, locale)}
                    </p>
                  ) : null}
                </div>
                <p className="shrink-0 text-sm text-secondary">
                  {formatListTokenAmount(row.amount, locale)}
                  {shareValue !== null ? ` · ${formatTwoDecimals(shareValue, locale)}%` : ""}
                </p>
              </div>
              {shareValue !== null ? (
                <div className="mt-3 h-1.5 w-full rounded-full bg-fill-strong">
                  <motion.div
                    initial={{ width: 0 }}
                    animate={{ width: `${shareValue}%` }}
                    transition={{ duration: 0.5, ease: "easeOut", delay: 0.1 + index * 0.06 }}
                    className="h-1.5 rounded-full bg-primary"
                  />
                </div>
              ) : null}
            </motion.div>
          );
        })}
      </div>
    </motion.div>
  );
}
