"use client";

import type { SWRResponse } from "swr";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { useTranslations } from "@/i18n/provider";
import { readApiErrorMessage } from "@/lib/api-error";
import { isUpdatingDeposits, useDepositSyncSWR } from "./deposit-sync-watch";
import {
  fetchTransactionsPageFromDashboard,
  type TransactionsPageResult,
} from "./transactions-page.data";
import { TransactionsTable } from "./transactions-results";

/** Once a minute while nothing is updating. */
export const LEDGER_ACTIVITY_REFRESH_MS = 60_000;

/**
 * The first rows of `/v1/transactions` for `query`, under the cache entry Transactions uses for
 * the same query. While SDP is still recording a wallet's deposits it reads again sooner.
 *
 * @param query - The ledger query (`limit=10`, `custodyWalletId=…&limit=20`); null reads nothing.
 * @returns The SWR response.
 */
export function useLedgerActivity(
  query: string | null
): SWRResponse<TransactionsPageResult, Error> {
  return useDepositSyncSWR<TransactionsPageResult>(
    query === null ? null : paymentsQueryKeys.transactions({ query }),
    () => fetchTransactionsPageFromDashboard(query ?? ""),
    LEDGER_ACTIVITY_REFRESH_MS
  );
}

/**
 * Ledger rows as every activity list draws them: the Transactions table, each row opening the
 * transaction's page. While SDP is still recording deposits it says so, and never claims there
 * is nothing; a failed first read says that instead, and a failed refresh keeps what it has, rows
 * or an empty list, with a note that it may be out of date.
 */
export function LedgerActivityRows({
  response: { data, error },
  issuedTokensByMint,
  receiptTokenMints,
  counterpartyNames,
  emptyMessage,
}: {
  response: Pick<SWRResponse<TransactionsPageResult, Error>, "data" | "error">;
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>;
  /** Earn receipt tokens the surface already knows (a wallet's own holdings): never marked unknown. */
  receiptTokenMints?: ReadonlySet<string>;
  counterpartyNames: ReadonlyMap<string, string>;
  emptyMessage: string;
}) {
  const t = useTranslations();
  const updating = isUpdatingDeposits(data);
  const rows = data?.transactions ?? [];
  // A failed refresh keeps what it has, and says it may be out of date.
  const refreshFailed =
    error !== undefined && data !== undefined ? (
      <p className="mt-2 text-meta text-error" role="status">
        {t("DashboardPayments.transactions.refreshFailed")}
      </p>
    ) : null;
  if (rows.length > 0) {
    return (
      <>
        {updating ? (
          <p className="mt-2 text-meta text-tertiary" role="status">
            {t("DashboardPayments.transactions.updatingActivity")}
          </p>
        ) : null}
        {refreshFailed}
        <div className="mt-3">
          <TransactionsTable
            transactions={rows}
            issuedTokensByMint={issuedTokensByMint}
            receiptTokenMints={receiptTokenMints}
            counterpartyNames={counterpartyNames}
          />
        </div>
      </>
    );
  }
  if (error !== undefined && data === undefined) {
    return (
      <p className="mt-4 text-body text-error">
        {readApiErrorMessage(error) || t("Shared.homeWorkspace.activityUnavailable")}
      </p>
    );
  }
  if (updating) {
    return (
      <>
        {refreshFailed}
        <p className="mt-4 text-body text-tertiary" role="status">
          {t("DashboardPayments.transactions.updatingActivity")}
        </p>
      </>
    );
  }
  return (
    <>
      {refreshFailed}
      <p className="mt-4 text-body text-tertiary">
        {data === undefined ? t("Shared.homeWorkspace.loadingRecentActivity") : emptyMessage}
      </p>
    </>
  );
}
