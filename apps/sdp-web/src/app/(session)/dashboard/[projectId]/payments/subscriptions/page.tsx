import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { fetchProjectCounterpartyAccounts } from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokenSymbolsWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { fetchPaymentsWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { getTranslations } from "@/i18n/server";
import { withDashboardPageTrace } from "@/lib/dashboard-page-trace";
import {
  fetchSubscriptionPlans,
  fetchSubscriptions,
  parseSubscriptionsListParams,
} from "./subscriptions.data";
import { SubscriptionsWorkspace } from "./subscriptions-workspace";

export const dynamic = "force-dynamic";

interface SubscriptionsPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SubscriptionsPage({ searchParams }: SubscriptionsPageProps) {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  const listState = parseSubscriptionsListParams((await searchParams) ?? {});

  return withDashboardPageTrace("dashboard.subscriptions.page", async ({ trace, apiClient }) => {
    const t = await getTranslations();
    const [plansResult, subscriptionsResult, walletsResult, accountsResult, issuedTokensResult] =
      await Promise.all([
        trace.step("fetch_subscription_plans", () => fetchSubscriptionPlans(apiClient.request, t)),
        trace.step("fetch_subscriptions", () =>
          fetchSubscriptions(apiClient.request, listState, t)
        ),
        trace.step("fetch_wallets", () =>
          fetchPaymentsWallets(apiClient.request, { includeBalances: true })
        ),
        trace.step("fetch_counterparty_accounts", () =>
          fetchProjectCounterpartyAccounts(apiClient.request)
        ),
        trace.step("fetch_issued_token_symbols", () =>
          fetchIssuedTokenSymbolsWhenIssuanceEnabled(apiClient.request)
        ),
      ]);

    // The API already leaves out a recurring payment's plans and subscriptions.
    const rows = {
      plans: plansResult.ok ? plansResult.data.subscriptionPlans : [],
      subscriptions: subscriptionsResult.ok ? subscriptionsResult.data.subscriptions : [],
    };
    const issuedTokens = issuedTokensResult.data ?? [];

    trace.log({
      plansOk: plansResult.ok,
      planTotal: plansResult.ok ? plansResult.data.total : null,
      planCount: rows.plans.length,
      subscriptionsOk: subscriptionsResult.ok,
      subscriptionCount: rows.subscriptions.length,
      walletsOk: walletsResult.ok,
      accountsOk: accountsResult.ok,
    });

    const lookupError = [
      walletsResult.ok ? null : t("DashboardPayments.subscriptions.walletsUnavailable"),
      accountsResult.ok ? null : t("DashboardPayments.subscriptions.accountsUnavailable"),
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div className="flex h-full min-h-0 w-full flex-col">
        <SubscriptionsWorkspace
          plans={rows.plans}
          plansError={plansResult.ok ? undefined : plansResult.error}
          subscriptions={rows.subscriptions}
          subscriptionsTotal={subscriptionsResult.ok ? subscriptionsResult.data.total : 0}
          subscriptionsError={subscriptionsResult.ok ? undefined : subscriptionsResult.error}
          listState={listState}
          wallets={walletsResult.data ?? []}
          accounts={accountsResult.data}
          issuedTokensByMint={Object.fromEntries(
            issuedTokens.map((token) => [token.mintAddress, token])
          )}
          issuedTokenSymbolsByMint={Object.fromEntries(
            issuedTokens.map((token) => [token.mintAddress, token.symbol])
          )}
          lookupError={lookupError || undefined}
        />
      </div>
    );
  });
}
