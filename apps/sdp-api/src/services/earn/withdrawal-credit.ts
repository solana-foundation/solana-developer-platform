import type { TokenBalanceDelta } from "@sdp/rpc/solana";
import { formatDecimalAmount, parseTokenAmount } from "@sdp/solana/amount";

/** What a finalized withdrawal paid: the full exit, and what its payout swap delivered. */
export interface WithdrawalCredit {
  tokenAmountSettled: string;
  payoutSwapSettled: string | null;
}

/**
 * Read a withdrawal's settlement from the receiver's balance changes in its transaction.
 * Every observer of a landed withdrawal (the worker's settlement and the owner-broadcast
 * scan) settles through here, so a payout swap is counted the same way on both paths.
 *
 * A payout swap spends its fixed input inside the transaction, so the receiver's
 * deposit-token change is only what the exit paid above it: the exit is that change plus
 * the input (0318). Lighthouse fails a transaction whose deposit-token balance fell, so a
 * landed one never shows a negative change. Both amounts or neither: the repair sweep
 * retries only rows with no exit amount, so recording the exit alone would leave the
 * payout unknown for good. Null when the balances don't show the credit.
 */
export function withdrawalCredit(
  tokenDelta: TokenBalanceDelta | null,
  payoutSwap: { input: string; delivered: TokenBalanceDelta | null } | null
): WithdrawalCredit | null {
  if (!tokenDelta) return null;
  if (payoutSwap === null) {
    if (tokenDelta.baseUnits <= 0n) return null;
    return {
      tokenAmountSettled: formatDecimalAmount(tokenDelta.baseUnits, tokenDelta.decimals),
      payoutSwapSettled: null,
    };
  }
  const { delivered } = payoutSwap;
  if (tokenDelta.baseUnits < 0n || !delivered || delivered.baseUnits <= 0n) return null;
  const withdrawn = tokenDelta.baseUnits + parseTokenAmount(payoutSwap.input, tokenDelta.decimals);
  return {
    tokenAmountSettled: formatDecimalAmount(withdrawn, tokenDelta.decimals),
    payoutSwapSettled: formatDecimalAmount(delivered.baseUnits, delivered.decimals),
  };
}
