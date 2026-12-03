"use client";

import { useParams } from "next/navigation";
import useSWR from "swr";
import { fetchEarnStrategies } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import { useOptionalDashboardWorkspace } from "@/contexts/dashboard-workspace-context";

const EMPTY: ReadonlyMap<string, string> = new Map();

/**
 * The receipt tokens SDP's own Earn vaults mint, keyed by mint, valued by the strategy's name.
 *
 * @param strategies - Discovery's strategies, in order.
 * @returns Each strategy's share mint mapped to its name; strategies without one are skipped,
 * and the first name for a mint wins.
 */
export function receiptTokensFromStrategies(
  strategies: readonly { name: string; shareMint?: string }[]
): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  for (const strategy of strategies) {
    if (strategy.shareMint && !tokens.has(strategy.shareMint)) {
      tokens.set(strategy.shareMint, strategy.name);
    }
  }
  return tokens;
}

async function readReceiptTokens(): Promise<ReadonlyMap<string, string>> {
  return receiptTokensFromStrategies(await fetchEarnStrategies());
}

/**
 * SDP's Earn receipt tokens for the current project's cluster: the share mints of the
 * strategies Earn discovery lists, which are exactly the shelf. The API reads each vault's share
 * mint on chain, so a new vault needs no dashboard change. A vault that leaves the shelf drops
 * out, and a holding in it reads as an unknown mint.
 *
 * Empty while loading, when the deployment or organization has no Earn, and when the read
 * fails: the tokens then read as unknown mints, which is the safe side. Outside a project
 * (component tests) there is no Earn to read.
 *
 * @returns Receipt-token mints mapped to their strategy's name.
 */
export function useEarnReceiptTokens(): ReadonlyMap<string, string> {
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
  return { ...symbols, ...Object.fromEntries(receiptTokens) };
}
