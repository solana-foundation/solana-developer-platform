"use client";

import { Button } from "@sdp/ui/button";
import Link from "next/link";
import { use } from "react";
import {
  LedgerActivityRows,
  useLedgerActivity,
} from "@/app/(session)/dashboard/[projectId]/activity/ledger-activity";
import { useTranslations } from "@/i18n/provider";
import { useProjectHref } from "@/lib/use-dashboard-project";
import {
  type IssuedTokensByMint,
  type WalletBalancesResult,
  walletTransactionsHref,
} from "./wallet-detail.shared";
import { NO_COUNTERPARTY_NAMES, useWalletTokenNames, walletLedgerQuery } from "./wallet-ledger";

/** The newest rows the tab lists; Transactions, narrowed to the wallet, pages the rest. */
const WALLET_ACTIVITY_ROWS = 50;

/**
 * The wallet's newest ledger rows, drawn and opened as every activity list's are. Search,
 * filters and older history are on Transactions narrowed to this wallet.
 */
export function WalletActivityTab({
  custodyWalletId,
  balancesPromise,
  issuedTokensPromise,
}: {
  custodyWalletId: string;
  balancesPromise: Promise<WalletBalancesResult>;
  issuedTokensPromise: Promise<IssuedTokensByMint>;
}) {
  const t = useTranslations();
  const projectHref = useProjectHref();
  const { balances } = use(balancesPromise);
  const issued = use(issuedTokensPromise);
  const { tokensByMint, receiptTokenMints } = useWalletTokenNames(
    custodyWalletId,
    balances,
    issued
  );
  const response = useLedgerActivity(walletLedgerQuery(custodyWalletId, WALLET_ACTIVITY_ROWS));
  const rows = response.data?.transactions.length ?? 0;
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-center justify-between gap-4">
        <p className="text-meta text-tertiary">
          {response.data?.nextCursor
            ? t("DashboardCustody.walletActivityLatestOnly", { count: rows })
            : null}
        </p>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <Link href={projectHref(walletTransactionsHref(custodyWalletId))}>
            {t("DashboardCustody.walletActivityOpenTransactions")}
          </Link>
        </Button>
      </div>
      <LedgerActivityRows
        response={response}
        issuedTokensByMint={tokensByMint}
        receiptTokenMints={receiptTokenMints}
        counterpartyNames={NO_COUNTERPARTY_NAMES}
        emptyMessage={t("DashboardCustody.walletNoActivityTabBody")}
      />
    </div>
  );
}
