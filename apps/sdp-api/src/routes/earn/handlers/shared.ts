import { currentClusterScope } from "@sdp/rpc/scope";
import { EARN_SWAP_DEFAULT_SLIPPAGE_BPS, earnSwapSourceTokens } from "@sdp/types/earn";
import { z } from "zod";
import { badRequest, badRequestQuery } from "@/lib/errors";
import type { AppContext } from "@/routes/earn/context";

/**
 * Query validation and deposit funding helpers shared by the core routes.
 * Query failures use one 400 convention. Body validation is
 * route-level middleware (`validateBody`); handlers read it via
 * `c.req.valid("json")`.
 */

export function parseQuery<Schema extends z.ZodType>(
  c: AppContext,
  schema: Schema
): z.output<Schema> {
  const parsed = schema.safeParse(c.req.query());

  if (!parsed.success) {
    throw badRequestQuery({ errors: z.treeifyError(parsed.error) });
  }

  return parsed.data;
}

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
    throw badRequest(
      `amount.mint is not a supported swap funding token on ${cluster}: ` +
        supported.map((token) => `${token.symbol} (${token.mint})`).join(", ")
    );
  }
  return {
    sourceTokenMint: fundingMint,
    slippageBps: slippageBps ?? EARN_SWAP_DEFAULT_SLIPPAGE_BPS,
  };
}
