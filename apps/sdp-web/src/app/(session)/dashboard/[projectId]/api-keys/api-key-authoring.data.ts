import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { fetchPaymentsWallets } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import type { SdpApiClient } from "@/lib/sdp-api";

/** The wallets an API key can be bound to. */
export async function fetchApiKeyAuthoringWallets(
  client: SdpApiClient
): Promise<PaymentsDashboardWallet[]> {
  const result = await fetchPaymentsWallets(client.request, { includeBalances: false });
  if (!result.ok) {
    throw new Error(result.error ?? "Unable to load wallets");
  }
  return result.data ?? [];
}
