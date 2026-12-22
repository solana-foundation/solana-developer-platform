import { currentClusterScope } from "@sdp/rpc/scope";
import { EARN_SWAP_DEFAULT_SLIPPAGE_BPS, earnSwapSourceTokens } from "@sdp/types/earn";
import { badRequest } from "@/lib/errors";
import { invalidField } from "@/lib/field-errors";

export interface EarnPageQuery {
  page: number;
  pageSize: number;
}

/** Repository limit/offset window for a 1-based page query. */
export function pageWindow({ page, pageSize }: EarnPageQuery): { limit: number; offset: number } {
  return { limit: pageSize, offset: (page - 1) * pageSize };
}

/** A deposit in its own mint goes directly to the vault. Other mints require a funding swap. */
export function resolveDepositSwapRequest(
  fundingMint: string,
  depositTokenMint: string,
  slippageBps?: number
): { sourceTokenMint: string; slippageBps: number } | null {
  if (fundingMint === depositTokenMint) return null;
  const { cluster } = currentClusterScope();
  const supported = earnSwapSourceTokens(cluster);
  if (supported.length === 0) {
    throw badRequest(
      "Funding swaps are only available on Mainnet. Use the strategy's deposit token.",
      {
        reason: "swap_requires_mainnet",
        depositTokenMint,
      }
    );
  }
  if (!supported.some((token) => token.mint === fundingMint)) {
    throw invalidField(
      "amount.mint",
      "invalid_value",
      `amount.mint is not a supported swap funding token on ${cluster}: ` +
        supported.map((token) => `${token.symbol} (${token.mint})`).join(", ")
    );
  }
  return {
    sourceTokenMint: fundingMint,
    slippageBps: slippageBps ?? EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
  };
}
