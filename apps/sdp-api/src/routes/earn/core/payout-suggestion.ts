import { currentClusterScope } from "@sdp/rpc/scope";
import { earnSwapSourceTokens, suggestedEarnPayoutMint } from "@sdp/types/earn";
import type { EarnCorePosition } from "@sdp/types/earn-core";
import { getDb } from "@/db/client";
import type { EarnReadablePositionRow } from "@/db/repositories/earn-movements.repository";
import { createOperationsRepository } from "@/db/repositories/operations.repository";
import { internalError } from "@/lib/errors";
import { isEarnPayoutSwapConfigured } from "@/lib/feature-flags";
import {
  offersInstantDirectWithdrawal,
  resolveVaultQueuedWithdrawClient,
} from "@/services/earn/execution-registry";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import type { Env } from "@/types/env";

/** Deposits read per position to suggest a payout token; a longer history suggests none. */
const DEPOSIT_FUNDING_READ_LIMIT = 50;

type SuggestionRow = Pick<
  EarnReadablePositionRow,
  "id" | "organization_id" | "environment" | "provider" | "token_mint"
>;

/**
 * Each holding's `suggestedPayoutMint`, by position ID: the stablecoin every recorded deposit
 * into it was swapped from, or null. A discovered holding has no recorded deposits, a history
 * longer than the read suggests nothing (an older deposit could disagree), and neither does a
 * strategy that can also queue an exit, whose instant route may be closed. A holding missing
 * from the map leaves the field out: this deployment doesn't offer payout swaps, the cluster
 * has no swap stablecoins (devnet), or the strategy has no instant direct exit. Every holding
 * that needs its deposit history shares one query, whatever the page size. The rows must share
 * one organization and environment, as one authorized read's do.
 */
export async function suggestPayoutMints(
  env: Env,
  holdings: readonly { row: SuggestionRow; discovered: boolean }[]
): Promise<Map<string, string | null>> {
  const suggestions = new Map<string, string | null>();
  const { cluster } = currentClusterScope();
  if (!isEarnPayoutSwapConfigured(env) || earnSwapSourceTokens(cluster).length === 0)
    return suggestions;
  const deadline = createVaultDeadline();
  const instant = new Map<string, boolean>();
  const queued = new Map<string, boolean>();
  const offers = (provider: string) => {
    let value = instant.get(provider);
    if (value === undefined) {
      value = offersInstantDirectWithdrawal(env, provider, deadline);
      instant.set(provider, value);
    }
    return value;
  };
  const queues = (provider: string) => {
    let value = queued.get(provider);
    if (value === undefined) {
      value = resolveVaultQueuedWithdrawClient(env, provider, deadline) !== null;
      queued.set(provider, value);
    }
    return value;
  };
  // A payout swap follows an instant direct exit in its transaction; a strategy whose exits
  // settle later offers none.
  const lookups: { id: string; tokenMint: string }[] = [];
  for (const { row, discovered } of holdings) {
    if (!offers(row.provider)) continue;
    // Where the instant exit can close and a queued one prepare instead, a default payout would
    // turn that withdrawal into a `delayed_route` 400; the caller can still name one.
    if (queues(row.provider) || discovered || row.token_mint === null) {
      suggestions.set(row.id, null);
      continue;
    }
    lookups.push({ id: row.id, tokenMint: row.token_mint });
  }
  const first = holdings[0]?.row;
  if (lookups.length === 0 || first === undefined) return suggestions;
  const fundingMints = await createOperationsRepository(
    getDb(env)
  ).readDepositFundingMintsByPosition({
    organizationId: first.organization_id,
    environment: first.environment,
    positionIds: lookups.map(({ id }) => id),
    limitPerPosition: DEPOSIT_FUNDING_READ_LIMIT + 1,
  });
  for (const { id, tokenMint } of lookups) {
    // The read answers every position it was asked about, [] for one with no deposits.
    const mints = fundingMints.get(id);
    if (mints === undefined) throw internalError("Earn deposit funding read omitted a position");
    suggestions.set(
      id,
      mints.length > DEPOSIT_FUNDING_READ_LIMIT
        ? null
        : suggestedEarnPayoutMint(mints, tokenMint, cluster)
    );
  }
  return suggestions;
}

/**
 * Sets `suggestedPayoutMint` on each projected position from {@link suggestPayoutMints}; one it
 * leaves out keeps the field absent. `requested` false reads and sets nothing, for a list read
 * that didn't ask.
 */
export async function attachPayoutSuggestions(
  env: Env,
  positions: readonly EarnCorePosition[],
  holdings: readonly { row: SuggestionRow; discovered: boolean }[],
  requested = true
): Promise<void> {
  if (!requested) return;
  const suggestions = await suggestPayoutMints(env, holdings);
  for (const position of positions) {
    const suggestion = suggestions.get(position.id);
    if (suggestion !== undefined) position.suggestedPayoutMint = suggestion;
  }
}
