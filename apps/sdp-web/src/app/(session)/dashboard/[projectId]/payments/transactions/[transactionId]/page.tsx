import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { fetchCounterparty } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokensByMintWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import {
  fetchTransactionDetail,
  readPaymentTransfer,
} from "@/app/(session)/dashboard/[projectId]/payments/transactions/transaction-detail.data";
import { TransactionDetailWorkspace } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transaction-detail-workspace";
import { withDashboardPageTrace } from "@/lib/dashboard-page-trace";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { PAYMENT_TRANSACTIONS_HREF } from "@/lib/payments-routes";
import { requestProjectHref } from "@/lib/sdp-api";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";

export const dynamic = "force-dynamic";

export default async function TransactionDetailRoute({
  params,
}: {
  params: Promise<{ transactionId: string }>;
}) {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  const { transactionId } = await params;

  return withDashboardPageTrace(
    "dashboard.payments.transaction.detail.page",
    async ({ trace, apiClient }) => {
      const [detail, issuedTokensByMint] = await Promise.all([
        trace.step("fetch_transaction_detail", () =>
          fetchTransactionDetail(apiClient, transactionId)
        ),
        trace.step("fetch_issued_tokens", () =>
          fetchIssuedTokensByMintWhenIssuanceEnabled(apiClient.request)
        ),
      ]);
      // A payment's transfer is the browser's to read; the page seeds it as soon as the row is
      // known to be a payment, beside the contact's read. The seed handles its own failure.
      const seeds =
        detail.status === "found" && detail.transaction.module === "payments"
          ? [
              seedDashboardRead(
                paymentsQueryKeys.paymentTransfer({ transferId: detail.transaction.moduleId }),
                readPaymentTransfer(apiClient, detail.transaction.moduleId)
              ),
            ]
          : [];
      // The ledger row carries the contact's id; its name comes from the contact itself, so an
      // older or archived contact still names the page. A missing contact keeps the id.
      const counterpartyId = detail.status === "found" ? detail.transaction.counterpartyId : null;
      const counterpartyName =
        counterpartyId === null
          ? null
          : await trace.step(
              "fetch_counterparty",
              async () =>
                (await fetchCounterparty(apiClient.request, counterpartyId))?.displayName ?? null
            );

      trace.log({ status: detail.status });

      switch (detail.status) {
        case "not_found":
          return redirect(await requestProjectHref(PAYMENT_TRANSACTIONS_HREF));
        case "error":
          return (
            <div className="flex h-full min-h-0 w-full flex-col">
              <TransactionDetailWorkspace
                transaction={null}
                issuedTokensByMint={issuedTokensByMint}
                counterpartyName={counterpartyName}
                error={detail.error}
              />
            </div>
          );
        case "found":
          return (
            <DashboardReadSeeds seeds={seeds}>
              <div className="flex h-full min-h-0 w-full flex-col">
                <TransactionDetailWorkspace
                  transaction={detail.transaction}
                  issuedTokensByMint={issuedTokensByMint}
                  counterpartyName={counterpartyName}
                />
              </div>
            </DashboardReadSeeds>
          );
        default:
          return detail satisfies never;
      }
    }
  );
}
