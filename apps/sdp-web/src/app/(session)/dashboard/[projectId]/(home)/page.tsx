import { auth } from "@clerk/nextjs/server";
import { HomeWorkspace } from "@/app/(session)/dashboard/[projectId]/home-workspace";
import { fetchCounterparties } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { resolveTotalBalance } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import {
  fetchPaymentsAggregate,
  fetchPaymentsIssuedTokenSymbols,
  fetchPaymentsWallets,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { issuance } from "@/flags/modules";
import { isModuleInDeploymentReleaseChannel } from "@/flags/release-channel";
import { getTranslations } from "@/i18n/server";
import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";

/** The contacts Recent activity can name: the first page, as the Transactions page reads. */
const HOME_CONTACT_LIMIT = 100;

export default async function DashboardPage() {
  const [t, { orgId }, custodyEnabled, issuanceEnabled] = await Promise.all([
    getTranslations(),
    auth(),
    isModuleInDeploymentReleaseChannel("custody"),
    issuance(),
  ]);
  if (!orgId) {
    return null;
  }

  if (!custodyEnabled) {
    return (
      <HomeWorkspace
        totalBalance={null}
        totalBalanceError={null}
        wallets={[]}
        balances={[]}
        walletCount={0}
        issuedTokens={[]}
        balancesReadAtMs={null}
      />
    );
  }

  const trace = createTimedTrace("dashboard.home.page");
  try {
    const apiClient = await trace.step("create_sdp_api_client", () =>
      createSdpApiClient(trace.childContext("dashboard.home.api"))
    );
    const [aggregateResult, walletsResult, issuedTokensResult, counterparties] = await Promise.all([
      trace.step("fetch_payments_aggregate", () => fetchPaymentsAggregate(apiClient.request)),
      trace.step("fetch_wallet_summaries", () =>
        fetchPaymentsWallets(apiClient.request, { view: "summary" })
      ),
      issuanceEnabled
        ? trace.step("fetch_issued_token_symbols", () =>
            fetchPaymentsIssuedTokenSymbols(apiClient.request)
          )
        : Promise.resolve({ ok: true as const, data: [] }),
      // Recent activity names a contact as Transactions does, from the same first page.
      trace.step("fetch_counterparties", () =>
        fetchCounterparties(apiClient.request, { page: 1, pageSize: HOME_CONTACT_LIMIT })
      ),
    ]);

    const readAtMs = Date.now();
    const wallets = walletsResult.data ?? [];
    const isWalletEmptyState = walletsResult.ok && wallets.length === 0;
    const balances = aggregateResult.data?.balances ?? [];
    const totalBalance = resolveTotalBalance(balances);

    const aggregateError =
      aggregateResult.ok || isWalletEmptyState
        ? null
        : t("Shared.homeWorkspace.balanceDataUnavailable");

    trace.log({
      ok: true,
      walletCount: wallets.length,
      hasAggregate: Boolean(aggregateResult.data?.balances),
    });

    return (
      <HomeWorkspace
        totalBalance={totalBalance}
        totalBalanceError={aggregateError}
        wallets={wallets}
        // Already on the wire for the total; the home page used to discard the
        // per-token rows and the wallet count that came back with it.
        balances={balances}
        walletCount={aggregateResult.data?.walletCount ?? wallets.length}
        issuedTokens={issuedTokensResult.data ?? []}
        counterparties={counterparties.data.map((counterparty) => ({
          id: counterparty.id,
          name: counterparty.displayName,
        }))}
        balancesReadAtMs={readAtMs}
      />
    );
  } catch (error) {
    trace.log({
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    throw error;
  }
}
