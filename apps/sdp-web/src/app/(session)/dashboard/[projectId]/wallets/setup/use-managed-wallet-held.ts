"use client";

import useSWR from "swr";
import { z } from "zod";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { dashboardRequest } from "@/lib/dashboard-fetch";

// `GET /v1/wallets` lists active wallets only; a Managed one names no Connection.
const providerWalletsResponseSchema = z.object({
  data: z.object({
    wallets: z.array(z.object({ custodyConnectionId: z.string().min(1).optional() })),
  }),
});

async function fetchManagedWalletHeld(provider: KnownCustodyProvider): Promise<boolean> {
  const query = new URLSearchParams({ view: "summary", provider });
  const response = await dashboardRequest(`/api/dashboard/wallets?${query.toString()}`, {});
  if (!response.ok) {
    throw new Error(`Request failed (${response.status})`);
  }
  const parsed = providerWalletsResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Invalid custody wallet response");
  }
  return parsed.data.data.wallets.some((wallet) => wallet.custodyConnectionId === undefined);
}

export type ManagedWalletHeld =
  | { status: "not_read" }
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "read"; held: boolean };

/**
 * Whether the project already holds an active Managed wallet of `provider`, for a provider that
 * takes one wallet per project: the API answers a second create with 409. `null` reads nothing.
 */
export function useManagedWalletHeld(provider: KnownCustodyProvider | null): ManagedWalletHeld {
  const { data, error } = useSWR(
    provider === null ? null : custodyQueryKeys.managedWalletHeld({ provider }),
    ([, keyProvider]) => fetchManagedWalletHeld(keyProvider)
  );
  if (provider === null) return { status: "not_read" };
  if (error !== undefined) {
    return {
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (data === undefined) return { status: "loading" };
  return { status: "read", held: data };
}
