import { type FetchedTransaction, tokenBalanceEvidence } from "@sdp/rpc/solana";
import { compareDecimalAmounts, formatDecimalAmount } from "@sdp/solana/amount";

import type { EarnMovementDirection } from "@sdp/types/earn";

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
  if (!mint || !["hastra", "jupiter_lend", "veda"].includes(provider)) return;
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
  const before = tx.preTokenBalances.find(matches);
  // tokenBalanceEvidence also verifies creation and closure.
  return before ? formatDecimalAmount(before.amount, decimals) : "0";
}
