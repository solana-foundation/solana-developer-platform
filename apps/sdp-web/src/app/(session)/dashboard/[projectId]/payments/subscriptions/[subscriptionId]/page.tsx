import { auth } from "@clerk/nextjs/server";
import { notFound, redirect } from "next/navigation";
import {
  type CounterpartyLookup,
  fetchProjectCounterpartyAccounts,
  lookupCounterparty,
} from "@/app/(session)/dashboard/[projectId]/payments/counterparty/counterparty-page.data";
import { fetchIssuedTokenSymbolsWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import { fetchPaymentsWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { SubscriptionDetailWorkspace } from "@/app/(session)/dashboard/[projectId]/payments/subscriptions/subscription-detail-workspace";
import {
  fetchSubscriptionById,
  fetchSubscriptionCollectionAttempts,
  fetchSubscriptionPlanById,
  parseCollectionAttemptsPage,
} from "@/app/(session)/dashboard/[projectId]/payments/subscriptions/subscriptions.data";
import { getTranslations } from "@/i18n/server";
import { withDashboardPageTrace } from "@/lib/dashboard-page-trace";

export const dynamic = "force-dynamic";

export default async function SubscriptionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ subscriptionId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orgId } = await auth();
  if (!orgId) {
    redirect("/dashboard");
  }

  const { subscriptionId } = await params;
  const attemptsPage = parseCollectionAttemptsPage((await searchParams) ?? {});

  return withDashboardPageTrace(
    "dashboard.subscriptions.detail.page",
    async ({ trace, apiClient }) => {
      const t = await getTranslations();
      const [subscriptionResult, attemptsResult, walletsResult, accountsResult, issuedTokens] =
        await Promise.all([
          trace.step("fetch_subscription", () =>
            fetchSubscriptionById(apiClient.request, subscriptionId, t)
          ),
          trace.step("fetch_collection_attempts", () =>
            fetchSubscriptionCollectionAttempts(apiClient.request, subscriptionId, t, attemptsPage)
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

      if (!subscriptionResult.ok) {
        if (subscriptionResult.status === 404) return notFound();
        throw new Error(subscriptionResult.error);
      }
      const { subscription } = subscriptionResult.data;
      // Read once here, so the server render and hydration offer the same actions.
      const renderedAt = Date.now();
      const [planResult, counterparty] = await Promise.all([
        trace.step("fetch_subscription_plan", () =>
          fetchSubscriptionPlanById(apiClient.request, subscription.planId, t)
        ),
        trace.step("fetch_subscription_counterparty", () =>
          lookupCounterparty(apiClient.request, subscription.counterpartyId)
        ),
      ]);

      trace.log({
        status: subscription.status,
        planOk: planResult.ok,
        attemptsOk: attemptsResult.ok,
        walletsOk: walletsResult.ok,
        accountsOk: accountsResult.ok,
      });

      return (
        <SubscriptionDetailWorkspace
          subscription={subscription}
          plan={planResult.ok ? planResult.data.subscriptionPlan : null}
          counterpartyLabel={counterpartyLabel(counterparty, t)}
          wallets={walletsResult.data ?? []}
          accounts={accountsResult.data}
          issuedTokensByMint={Object.fromEntries(
            (issuedTokens.data ?? []).map((token) => [token.mintAddress, token])
          )}
          collectionAttempts={attemptsResult.ok ? attemptsResult.data.collectionAttempts : []}
          collectionAttemptsTotal={attemptsResult.ok ? attemptsResult.data.total : 0}
          collectionAttemptsPage={attemptsPage}
          collectionAttemptsError={attemptsResult.ok ? undefined : attemptsResult.error}
          renderedAt={renderedAt}
        />
      );
    }
  );
}

/** What the detail page names the subscriber as, for each answer the lookup gives. */
function counterpartyLabel(
  counterparty: CounterpartyLookup,
  t: Awaited<ReturnType<typeof getTranslations>>
): string {
  switch (counterparty.kind) {
    case "found":
      return counterparty.counterparty.displayName;
    case "missing":
      return t("DashboardPayments.recurring.counterpartyArchived");
    case "failed":
      return t("DashboardPayments.recurring.counterpartyUnavailable");
    default: {
      const exhaustive: never = counterparty;
      throw new Error(`Unknown counterparty lookup: ${JSON.stringify(exhaustive)}`);
    }
  }
}
