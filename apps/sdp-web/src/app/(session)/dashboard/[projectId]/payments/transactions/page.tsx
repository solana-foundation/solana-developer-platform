import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { fetchCounterparties } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokensByMintWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { fetchPaymentsWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { parseTransactionFilters } from "@/app/(session)/dashboard/[projectId]/payments/transactions/transactions-query";
import { getDashboardFlags } from "@/flags/dashboard";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { enabledPaymentTransactionKinds, enabledTransactionModules } from "./transaction-modules";
import { fetchTransactionsPage, transactionsApiQuery } from "./transactions-page.data";
import { TransactionsWorkspace } from "./transactions-workspace";

interface TransactionsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

// The filter menu offers, and the Contact column names, the first page of contacts at the
// API's maximum page size; a contact beyond it still filters by id from a deep link.
const CONTACT_OPTION_LIMIT = 100;

export default async function TransactionsPage({ searchParams }: TransactionsPageProps) {
  const { orgId } = await auth();
  if (!orgId) redirect("/dashboard");

  const [params, flags] = await Promise.all([searchParams, getDashboardFlags()]);
  const modules = enabledTransactionModules(flags);
  const filters = parseTransactionFilters(params, modules);
  const trace = createTimedTrace("dashboard.payments.transactions.page");
  const apiClient = await trace.step("create_sdp_api_client", () =>
    createSdpApiClient(trace.childContext("dashboard.payments.transactions.api"))
  );
  const [issuedTokensByMint, wallets, counterparties] = await Promise.all([
    trace.step("fetch_issued_tokens", () =>
      fetchIssuedTokensByMintWhenIssuanceEnabled(apiClient.request)
    ),
    trace.step("fetch_wallets", () => fetchPaymentsWallets(apiClient.request, { view: "summary" })),
    trace.step("fetch_counterparties", () =>
      fetchCounterparties(apiClient.request, { page: 1, pageSize: CONTACT_OPTION_LIMIT })
    ),
  ]);
  trace.log({ ok: true });
  const query = transactionsApiQuery(filters);
  // Started last and never awaited: nothing above can fail or wait once it is in flight, so
  // the list is always there to see how it ends.
  const transactionsRead = fetchTransactionsPage(apiClient, query);

  return (
    <DashboardReadSeeds
      seeds={[seedDashboardRead(paymentsQueryKeys.transactions({ query }), transactionsRead)]}
    >
      <TransactionsWorkspace
        initialFilters={filters}
        modules={modules}
        paymentKinds={enabledPaymentTransactionKinds(flags)}
        issuedTokensByMint={issuedTokensByMint}
        wallets={(wallets.data ?? []).map((wallet) => ({
          id: wallet.id,
          label: wallet.label,
          publicKey: wallet.publicKey,
        }))}
        counterparties={counterparties.data.map((counterparty) => ({
          id: counterparty.id,
          name: counterparty.displayName,
        }))}
      />
    </DashboardReadSeeds>
  );
}
