import { auth } from "@clerk/nextjs/server";
import { fetchIssuedTokensByMintWhenIssuanceEnabled } from "@/app/(session)/dashboard/[projectId]/payments/issued-tokens.server";
import {
  fetchPaymentsAggregate,
  fetchPaymentsWallets,
} from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { getTranslations } from "@/i18n/server";
import { createTimedTrace } from "@/lib/request-tracing";
import { createSdpApiClient } from "@/lib/sdp-api";
import { HoldingsWorkspace } from "./holdings-workspace";

export default async function TokenHoldingsPage() {
  const t = await getTranslations();
  const { orgId } = await auth();
  if (!orgId) {
    return null;
  }

  const trace = createTimedTrace("dashboard.tokens.page");
  const apiClient = await trace.step("create_sdp_api_client", () =>
    createSdpApiClient(trace.childContext("dashboard.tokens.api"))
  );
  // Same aggregate the home page already reads, so this page needs no new endpoint
  // and cannot disagree with the card it was opened from.
  // Issued tokens tell the unknown-mint badge which unlisted mints are the project's own.
  // Wallet summaries tell the project's Earn positions apart, so a receipt token is valued as
  // the Overview values it.
  const [aggregateResult, walletsResult, issuedTokensByMint] = await Promise.all([
    trace.step("fetch_payments_aggregate", () => fetchPaymentsAggregate(apiClient.request)),
    trace.step("fetch_wallet_summaries", () =>
      fetchPaymentsWallets(apiClient.request, { view: "summary" })
    ),
    trace.step("fetch_issued_tokens", () =>
      fetchIssuedTokensByMintWhenIssuanceEnabled(apiClient.request)
    ),
  ]);

  trace.log({ ok: aggregateResult.ok, hasAggregate: Boolean(aggregateResult.data?.balances) });

  if (!aggregateResult.ok && !aggregateResult.data) {
    return (
      <p className="py-10 text-sm text-destructive-strong">
        {t("Shared.homeWorkspace.holdingsUnavailable")}
      </p>
    );
  }

  return (
    <HoldingsWorkspace
      balances={aggregateResult.data?.balances ?? []}
      wallets={walletsResult.data ?? []}
      walletsUnavailable={!walletsResult.ok}
      issuedMints={Object.keys(issuedTokensByMint)}
    />
  );
}
