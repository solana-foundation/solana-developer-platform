import type { UnifiedTransactionModule } from "@sdp/types/unified-transactions";
import { fetchCounterparties } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokensByMintWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { fetchPaymentsWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { getDashboardFlags } from "@/flags/dashboard";
import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";
import { enabledPaymentTransactionKinds, enabledTransactionModules } from "./transaction-modules";
import { fetchTransactionsPage } from "./transactions-page.data";
import { parseTransactionFilters } from "./transactions-query";
import { TransactionsWorkspace } from "./transactions-workspace";

// The filter menu offers, and the Contact column names, the first page of contacts at the
// API's maximum page size; a contact beyond it still filters by id from a deep link.
const CONTACT_OPTION_LIMIT = 100;

/**
 * The ledger's workspace, read on the server from the URL's filters: every module the dashboard
 * shows (Activity), or one module's (`lockedModule`, as Payments' Activity tab).
 */
export async function TransactionsWorkspaceData({
  params,
  lockedModule,
}: {
  params: Record<string, string | string[] | undefined>;
  lockedModule?: UnifiedTransactionModule;
}) {
  const flags = await getDashboardFlags();
  const enabled = enabledTransactionModules(flags);
  const modules =
    lockedModule === undefined ? enabled : enabled.filter((module) => module === lockedModule);
  const parsed = parseTransactionFilters(params, modules);
  const filters = lockedModule === undefined ? parsed : { ...parsed, module: lockedModule };
  const trace = createTimedTrace("dashboard.activity.workspace");
  const apiClient = await trace.step("create_sdp_api_client", () =>
    createSdpApiClient(trace.childContext("dashboard.activity.api"))
  );
  const [result, issuedTokensByMint, wallets, counterparties] = await Promise.all([
    trace.step("fetch_transactions_page", () => fetchTransactionsPage(apiClient, filters)),
    trace.step("fetch_issued_tokens", () =>
      fetchIssuedTokensByMintWhenIssuanceEnabled(apiClient.request)
    ),
    trace.step("fetch_wallets", () => fetchPaymentsWallets(apiClient.request, { view: "summary" })),
    trace.step("fetch_counterparties", () =>
      fetchCounterparties(apiClient.request, { page: 1, pageSize: CONTACT_OPTION_LIMIT })
    ),
  ]);
  trace.log({ ok: true, lockedModule, resultCount: result.transactions.length });

  return (
    <TransactionsWorkspace
      initialFilters={filters}
      modules={modules}
      paymentKinds={enabledPaymentTransactionKinds(flags)}
      lockedModule={lockedModule}
      initialResult={result}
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
  );
}
