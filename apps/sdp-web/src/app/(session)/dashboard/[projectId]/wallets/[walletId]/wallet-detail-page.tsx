import { auth } from "@clerk/nextjs/server";
import type { CustodyWalletMetadataResponse, CustodyWalletTokenBalance } from "@sdp/types/custody";
import { notFound, redirect } from "next/navigation";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import {
  formatCustodyProviderName,
  getCustodyProviderEntry,
  isKnownCustodyProvider,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { formatWalletPurposeLabel } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-format-utils";
import { issuance } from "@/flags";
import { getTranslations } from "@/i18n/server";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { DashboardReadSeeds, seedDashboardRead } from "@/lib/dashboard-read-seed";
import { createSdpApiClient, requestMemberRole, type SdpApiClient } from "@/lib/sdp-api";
import { getWalletMetadataPath } from "@/lib/sdp-api-paths";
import { resolveWalletConnectionRow } from "./wallet-connection-row";
import type { IssuedTokensByMint, WalletPageView } from "./wallet-detail.shared";
import { WalletDetailView } from "./wallet-detail-view";

interface OwnedTokenRoute {
  id: string;
  mintAddress: string | null;
  name?: string | null;
  symbol?: string | null;
}

async function getWalletDetail(
  request: SdpApiClient["request"],
  walletId: string
): Promise<CustodyWalletMetadataResponse["wallet"]> {
  const response = await request(getWalletMetadataPath(walletId));
  if (response.status === 404) {
    notFound();
  }
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SDP API request failed (${response.status}): ${body}`);
  }

  const json = (await response.json()) as { data?: CustodyWalletMetadataResponse };
  const wallet = json.data?.wallet;
  if (!wallet) {
    notFound();
  }

  return wallet;
}

/** The first read of the wallet's balances, resolving to what the browser's own read does. */
async function readWalletBalances(
  request: SdpApiClient["request"],
  walletId: string
): Promise<CustodyWalletTokenBalance[]> {
  const response = await request(`/v1/payments/wallets/${encodeURIComponent(walletId)}/balances`);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SDP API request failed (${response.status}): ${body}`);
  }
  // SAFETY: sdp-api's envelope for this route; the balances array is checked before it is returned.
  const json = (await response.json()) as {
    data?: { walletBalances?: { balances?: CustodyWalletTokenBalance[] } };
  };
  const balances = json.data?.walletBalances?.balances;
  if (!Array.isArray(balances)) {
    throw new Error("Wallet balance response did not include balances.");
  }
  return balances;
}

/** Tokens this organization issued, by mint; empty when the lookup fails. */
async function getIssuedTokens(request: SdpApiClient["request"]): Promise<IssuedTokensByMint> {
  try {
    const response = await request("/v1/issuance/tokens?page=1&pageSize=100");
    if (!response.ok) return {};
    const json = (await response.json()) as { data?: OwnedTokenRoute[] };
    const tokens: IssuedTokensByMint = {};
    for (const token of json.data ?? []) {
      if (typeof token.id !== "string" || !token.mintAddress?.trim()) continue;
      tokens[token.mintAddress] = {
        id: token.id,
        name: token.name ?? null,
        symbol: token.symbol?.trim() || null,
      };
    }
    return tokens;
  } catch {
    return {};
  }
}

type Translate = Awaited<ReturnType<typeof getTranslations>>;
type WalletConnectionRow = Awaited<ReturnType<typeof resolveWalletConnectionRow>>;
/** What the page shows about the wallet itself, from its record and its connection's. */
function toWalletPageView(
  wallet: CustodyWalletMetadataResponse["wallet"],
  connection: WalletConnectionRow,
  canManageCustody: boolean,
  t: Translate
): WalletPageView {
  const provider =
    wallet.provider && isKnownCustodyProvider(wallet.provider) ? wallet.provider : null;
  const label = wallet.label?.trim() || null;
  return {
    walletId: wallet.walletId,
    custodyWalletId: wallet.id,
    name: label ?? t("DashboardCustody.untitledWallet"),
    label,
    publicKey: wallet.publicKey,
    provider,
    providerName: provider
      ? formatCustodyProviderName(provider)
      : (wallet.provider ?? t("DashboardCustody.unknown")),
    purposeLabel: formatWalletPurposeLabel(wallet.purpose, t),
    createdAt: wallet.createdAt ?? null,
    isRuntimeExecutionAllowed: wallet.isRuntimeExecutionAllowed,
    supportsSignerCheck: provider
      ? getCustodyProviderEntry(provider).supportsSigning
      : !wallet.provider,
    connection:
      connection === null ? null : { label: connection.label, href: connection.href ?? null },
    canManageCustody,
    providerPolicy: wallet.providerPolicy,
  };
}

/**
 * One wallet's page. The wallet itself is read before anything renders (its name heads the
 * page). Its balances are the browser's to read: the page only seeds that read, unawaited, so
 * the first figure streams in with the page. The issued-token names are handed over as a promise.
 */
export async function WalletDetailPage({ params }: { params: Promise<{ walletId: string }> }) {
  const [t, { orgId }, { walletId }, issuanceEnabled] = await Promise.all([
    getTranslations(),
    auth(),
    params,
    issuance(),
  ]);
  if (!orgId) {
    redirect("/dashboard");
  }

  const resolvedWalletId = decodeURIComponent(walletId);
  const apiClient = await createSdpApiClient();
  const walletPromise = getWalletDetail(apiClient.request, resolvedWalletId);
  // Issuance off means the API refuses `/v1/issuance/tokens`; nothing on the page needs them then.
  const issuedTokensPromise = issuanceEnabled
    ? getIssuedTokens(apiClient.request)
    : Promise.resolve<IssuedTokensByMint>({});
  const [wallet, memberRole] = await Promise.all([walletPromise, requestMemberRole()]);
  // Started once the wallet is known to exist, and never awaited here: a wallet that is not
  // found would otherwise leave a rejected read with nothing observing it.
  const balancesRead = readWalletBalances(apiClient.request, wallet.walletId);

  const canManageCustody = resolveDashboardAccess(memberRole).capabilities.canManageCustody;
  const connection = await resolveWalletConnectionRow({
    client: apiClient,
    connectionId: wallet.custodyConnectionId,
    canManageCustody,
  });
  const view = toWalletPageView(wallet, connection, canManageCustody, t);

  return (
    <DashboardReadSeeds
      seeds={[
        seedDashboardRead(
          custodyQueryKeys.walletBalances({ walletId: wallet.walletId }),
          balancesRead
        ),
      ]}
    >
      <WalletDetailView
        wallet={view}
        issuedTokensPromise={issuedTokensPromise}
        issuanceEnabled={issuanceEnabled}
      />
    </DashboardReadSeeds>
  );
}
