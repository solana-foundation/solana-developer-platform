import type { UnifiedTransactionsListResponse } from "@sdp/types/unified-transactions";
import { z } from "zod";
import {
  DEFAULT_TRANSACTION_PAGE_SIZE,
  type TransactionFilters,
  toTransactionsApiQuery,
} from "@/app/(session)/dashboard/[projectId]/payments/transactions/transactions-query";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import type { SdpApiClient } from "@/lib/sdp-api";
import { unifiedTransactionsListResponseSchema } from "./unified-transactions-schema";

export type TransactionsPageResult = UnifiedTransactionsListResponse;

/**
 * One page of the ledger with the query it answers. The list keeps an earlier query's rows on
 * screen while the next query loads, and tells them apart by this query.
 */
export interface TransactionsPageRead {
  query: string;
  page: TransactionsPageResult;
}

/**
 * The `/v1/transactions` query string for one dashboard page (the chosen page size, 25 by
 * default), and the SWR key for the client fetch: identical filter sets share one cache entry.
 */
export function transactionsApiQuery(filters: TransactionFilters): string {
  return toTransactionsApiQuery(
    filters,
    filters.pageSize ?? DEFAULT_TRANSACTION_PAGE_SIZE
  ).toString();
}

/** The server's read of one page, resolving to what the browser's own read does. */
export async function fetchTransactionsPage(
  apiClient: SdpApiClient,
  query: string
): Promise<TransactionsPageRead> {
  const page = unifiedTransactionsListResponseSchema.parse(
    await apiClient.fetch<unknown>(`/v1/transactions?${query}`)
  );
  return { query, page };
}

/**
 * Fetches `/v1/transactions` through the `/api/dashboard/payments/transactions`
 * proxy, which authenticates the session server-side and forwards the query
 * string untouched. Throws on a non-ok response so SWR surfaces it as `error`.
 */
export async function fetchTransactionsPageFromDashboard(
  query: string
): Promise<TransactionsPageRead> {
  const result = await dashboardFetch<unknown>(`/api/dashboard/payments/transactions?${query}`);
  if (!result.ok) throw new Error(result.error);
  const page = z.object({ data: unifiedTransactionsListResponseSchema }).parse(result.data).data;
  return { query, page };
}
