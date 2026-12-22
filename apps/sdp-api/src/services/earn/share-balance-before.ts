import {
  type FetchedTransaction,
  singleTokenBalanceBefore,
  tokenBalanceEvidence,
} from "@sdp/rpc/solana";
import { compareDecimalAmounts, formatDecimalAmount } from "@sdp/solana/amount";

import type { EarnMovementDirection } from "@sdp/types/earn";
import { earnProviderUsesSingleShareAccount } from "@sdp/types/provider-access";

/**
 * These adapters read one owner share account. A Kamino receipt, for
 * example, cannot tell us how many units were also in a farm. Never infer
 * that a balance absent from the transaction is a zero wallet balance.
 */
export function shareBalanceBefore(
  tx: FetchedTransaction,
  provider: string,
  owner: string,
  mint: string | null,
  direction: EarnMovementDirection,
  units: string
): string | undefined {
  if (!mint || !earnProviderUsesSingleShareAccount(provider)) return;
  const evidence = tokenBalanceEvidence(tx, { owner, mint });
  if (!("delta" in evidence) || !evidence.delta) return;
  const { baseUnits, decimals } = evidence.delta;
  const delivered = direction === "deposit" ? baseUnits : -baseUnits;
  if (
    delivered <= 0n ||
    compareDecimalAmounts(formatDecimalAmount(delivered, decimals), units) !== 0
  )
    return;
  const matches = (row: FetchedTransaction["preTokenBalances"][number]) =>
    row.owner === owner && row.mint === mint;
  const accounts = new Set(
    [...tx.preTokenBalances, ...tx.postTokenBalances].filter(matches).map((row) => row.accountIndex)
  );
  if (accounts.size !== 1) return;
  // Only a proven account creation can establish a missing zero balance.
  if (!tx.preTokenBalances.some(matches)) return "0";
  const before = singleTokenBalanceBefore(tx.preTokenBalances, { owner, mint }, decimals);
  return before === undefined ? undefined : formatDecimalAmount(before, decimals);
}
