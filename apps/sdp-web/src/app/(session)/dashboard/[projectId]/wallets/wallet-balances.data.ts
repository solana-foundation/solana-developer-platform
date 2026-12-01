import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { dashboardFetch, dashboardRequest } from "@/lib/dashboard-fetch";
import { walletBalancesFromResponseSchema } from "./wallet-balance-schema";

export const BALANCE_REFRESH_INTERVAL_MS = 30_000;

interface ApiErrorEnvelope {
  error?: {
    message?: string;
  };
}

interface WalletBalancesEnvelope extends ApiErrorEnvelope {
  data?: {
    wallets?: Array<{
      walletId?: string;
      balances?: CustodyWalletTokenBalance[];
    }>;
  };
}

function getApiError(body: ApiErrorEnvelope, fallback: string): string {
  if (typeof body.error?.message === "string" && body.error.message) {
    return body.error.message;
  }

  return fallback;
}

export async function fetchWalletBalances(): Promise<Record<string, CustodyWalletTokenBalance[]>> {
  const response = await dashboardRequest(
    "/api/dashboard/wallets?includeBalances=true&view=summary",
    {
      method: "GET",
      cache: "no-store",
    }
  );
  const body = (await response.json().catch(() => ({}))) as WalletBalancesEnvelope;

  if (!response.ok) {
    throw new Error(getApiError(body, `Wallet balances request failed (${response.status}).`));
  }

  if (!Array.isArray(body.data?.wallets)) {
    throw new Error("Wallet balances response did not include wallets.");
  }

  return Object.fromEntries(
    body.data.wallets
      .filter(
        (wallet): wallet is { walletId: string; balances: CustodyWalletTokenBalance[] } =>
          Boolean(wallet.walletId) && Array.isArray(wallet.balances)
      )
      .map((wallet) => [wallet.walletId, wallet.balances])
  );
}

export async function fetchWalletBalance(walletId: string): Promise<CustodyWalletTokenBalance[]> {
  const result = await dashboardFetch<unknown>(
    `/api/dashboard/payments/wallets/${encodeURIComponent(walletId)}/balances`
  );
  if (!result.ok) throw new Error(result.error);
  return walletBalancesFromResponseSchema.parse(result.data);
}
