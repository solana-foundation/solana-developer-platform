import { auth } from "@clerk/nextjs/server";
import type { CustodyWalletMetadataResponse } from "@sdp/types/custody";
import { notFound, redirect } from "next/navigation";
import {
  formatCustodyProviderName,
  getCustodyProviderEntry,
  isKnownCustodyProvider,
} from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { formatWalletPurposeLabel } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-format-utils";
import { issuance } from "@/flags/modules";
import { getTranslations } from "@/i18n/server";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { createSdpApiClient, requestMemberRole, type SdpApiClient } from "@/lib/sdp-api";
import { getWalletMetadataPath } from "@/lib/sdp-api-paths";
import { resolveWalletConnectionRow } from "./wallet-connection-row";
import type {
  IssuedTokensByMint,
  WalletBalancesResult,
  WalletPageView,
} from "./wallet-detail.shared";
import { WalletDetailView } from "./wallet-detail-view";

interface WalletBalancesResponse {
  walletBalances?: {
    walletId: string;
    address: string;
    balances: WalletBalancesResult["balances"];
  };
}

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

async function getWalletTrackedBalances(
  request: SdpApiClient["request"],
  walletId: string,
  unavailableMessage: string
): Promise<WalletBalancesResult> {
  try {
    const response = await request(`/v1/payments/wallets/${encodeURIComponent(walletId)}/balances`);
    if (response.status === 404) {
      return { balances: [], error: null };
    }
    if (!response.ok) {
      return { balances: [], error: unavailableMessage };
    }

    const json = (await response.json()) as { data?: WalletBalancesResponse };
    return { balances: json.data?.walletBalances?.balances ?? [], error: null };
  } catch {
    return { balances: [], error: unavailableMessage };
  }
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
function supportsSignerCheck(wallet: CustodyWalletMetadataResponse["wallet"]) {
  const { signingMode, provider } = wallet;
  switch (signingMode) {
    case "approval_required":
      return false;
    case "automated":
    case undefined:
      return (
        provider !== undefined &&
        isKnownCustodyProvider(provider) &&
        getCustodyProviderEntry(provider).technicalCapabilities.supportsSynchronousSigning
      );
    default: {
      const unreachable: never = signingMode;
      throw new Error(`Unknown signing mode: ${unreachable}`);
    }
  }
}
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
    signingMode: wallet.signingMode,
    purposeLabel: formatWalletPurposeLabel(wallet.purpose, t),
    createdAt: wallet.createdAt ?? null,
    isRuntimeExecutionAllowed: wallet.isRuntimeExecutionAllowed,
    supportsSignerCheck: supportsSignerCheck(wallet),
    connection:
      connection === null ? null : { label: connection.label, href: connection.href ?? null },
    canManageCustody,
    providerPolicy: wallet.providerPolicy,
  };
}

/**
 * One wallet's page. The wallet itself is read before anything renders (its name heads the
 * page); balances and the issued-token names are handed to the view as promises, so each part streams in on its own instead of holding the page.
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
  const balancesPromise = getWalletTrackedBalances(
    apiClient.request,
    resolvedWalletId,
    t("DashboardCustody.trackedBalancesUnavailable")
  );
  // Issuance off means the API refuses `/v1/issuance/tokens`; nothing on the page needs them then.
  const issuedTokensPromise = issuanceEnabled
    ? getIssuedTokens(apiClient.request)
    : Promise.resolve<IssuedTokensByMint>({});
  const wallet = await walletPromise;

  const canManageCustody = resolveDashboardAccess(await requestMemberRole()).capabilities
    .canManageCustody;
  const connection = await resolveWalletConnectionRow({
    client: apiClient,
    connectionId: wallet.custodyConnectionId,
    canManageCustody,
  });
  const view = toWalletPageView(wallet, connection, canManageCustody, t);

  return (
    <WalletDetailView
      wallet={view}
      balancesPromise={balancesPromise}
      issuedTokensPromise={issuedTokensPromise}
      issuanceEnabled={issuanceEnabled}
    />
  );
}
