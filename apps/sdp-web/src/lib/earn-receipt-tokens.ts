"use client";

import type { EarnDiscoveryResponse } from "@sdp/types/earn-core";
import { useParams } from "next/navigation";
import useSWR from "swr";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";
import { earnCoreClient } from "./earn-core-data";

const DISCOVERY_PAGE_SIZE = 100;
/** A guard against a paging bug, far above any real catalogue (about 90 strategies today). */
const MAX_DISCOVERY_PAGES = 20;
const EMPTY: ReadonlyMap<string, string> = new Map();

/**
 * The receipt tokens SDP's own Earn vaults mint, keyed by mint, valued by the strategy's name.
 * Pure over discovery pages so the paging rule is testable apart from the fetch.
 *
 * @param pages - Discovery pages, in order.
 * @returns Each strategy's share mint mapped to its name; strategies without one are skipped.
 */
export function receiptTokensFromDiscovery(
  pages: readonly { strategies: readonly { name: string; shareMint?: string }[] }[]
): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  for (const page of pages) {
    for (const strategy of page.strategies) {
      if (strategy.shareMint && !tokens.has(strategy.shareMint)) {
        tokens.set(strategy.shareMint, strategy.name);
      }
    }
  }
  return tokens;
}

async function readReceiptTokens(): Promise<ReadonlyMap<string, string>> {
  const pages: EarnDiscoveryResponse[] = [];
  for (let page = 1; page <= MAX_DISCOVERY_PAGES; page += 1) {
    const response = await earnCoreClient.discovery({
      includeCatalogueOnly: true,
      page,
      pageSize: DISCOVERY_PAGE_SIZE,
    });
    pages.push(response);
    if (page * response.pageSize >= response.total || response.strategies.length === 0) break;
  }
  return receiptTokensFromDiscovery(pages);
}

/**
 * SDP's Earn receipt tokens for the current project's cluster, from Earn discovery (catalogue
 * rows included, so a holding in a vault that left the shelf still reads as ours). The API
 * reads each vault's share mint on chain, so a new vault needs no dashboard change.
 *
 * Empty while loading, when the deployment or organization has no Earn, and when the read
 * fails: the tokens then read as unknown mints, which is the safe side.
 *
 * @returns Receipt-token mints mapped to their strategy's name.
 */
export function useEarnReceiptTokens(): ReadonlyMap<string, string> {
  // Optional: shared token displays also render outside a project (tests, the public pay page),
  // where there is no Earn to read and every unlisted mint stays unknown.
  const workspace = useOptionalDashboardWorkspace();
  const projectId = useParams<{ projectId?: string }>()?.projectId;
  const earnOpen = workspace?.flags.markets === true && workspace.flags.earn;
  const key = earnOpen && projectId ? earnQueryKeys.receiptTokens(projectId) : null;
  const { data } = useSWR(key, readReceiptTokens, {
    revalidateOnFocus: false,
    dedupingInterval: 10 * 60_000,
    shouldRetryOnError: false,
  });
  return data ?? EMPTY;
}

/**
 * Display names by mint with SDP's receipt tokens added. A receipt token's name comes from the
 * API's catalogue, so it replaces whatever symbol the token reports for itself.
 *
 * @param symbols - Names a surface already holds, by mint.
 * @param receiptTokens - From {@link useEarnReceiptTokens}.
 * @returns The merged names.
 */
export function withReceiptTokenNames(
  symbols: Readonly<Record<string, string>>,
  receiptTokens: ReadonlyMap<string, string>
): Record<string, string> {
  return receiptTokens.size === 0
    ? { ...symbols }
    : { ...symbols, ...Object.fromEntries(receiptTokens) };
}
