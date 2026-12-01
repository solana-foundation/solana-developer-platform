import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { withDashboardPageTrace } from "@/lib/dashboard-page-trace";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import {
  parsePaymentRequestsListParams,
  readPaymentRequestsList,
} from "./payment-requests-page.data";
import { PaymentRequestsWorkspace } from "./payment-requests-workspace";

export const dynamic = "force-dynamic";

/**
 * The Requests list. The browser owns the read of the page the URL names; the server only
 * seeds it, unawaited. Paging, the status filter and the search navigate, so each new query
 * renders the page again and seeds its own read.
 */
export default async function PaymentRequestsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }
  const listState = parsePaymentRequestsListParams(await searchParams);

  return withDashboardPageTrace("dashboard.payment-requests.page", async ({ apiClient }) => {
    // One page, as the URL names it: listing reconciles each open request on chain, so the list
    // reads no more than it shows. Started last and never awaited: nothing after it can fail or
    // wait, so the list reading the key is always there to see how it ends.
    const listRead = readPaymentRequestsList(apiClient.request, listState);
    return (
      <DashboardReadSeeds
        seeds={[seedDashboardRead(paymentsQueryKeys.paymentRequests(listState), listRead)]}
      >
        <PaymentRequestsWorkspace listState={listState} />
      </DashboardReadSeeds>
    );
  });
}
