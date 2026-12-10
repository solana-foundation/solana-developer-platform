import { EARN_SWAP_DEFAULT_SLIPPAGE_BPS, type EarnStrategy } from "@sdp/types/earn";
import type { OperationIntent } from "@sdp/types/operations";
import { z } from "zod";
import {
  EARN_SLIPPAGE_PRESETS_BPS,
  EARN_SLIPPAGE_RANGE_BPS,
  type EarnSlippageChoice,
  earnSlippageBps,
  earnSlippageChoice,
  earnSlippageChoiceSchema,
} from "./earn-slippage";

/**
 * A deposit's request: the tolerance it is sent with and the intent and retry fingerprint it is
 * prepared under. No "use client" directive: nothing here renders.
 */

/** A tolerance as chosen, with whether it was chosen for a swap. */
export const earnDepositSlippageChoiceSchema = z.object({
  choice: earnSlippageChoiceSchema,
  swap: z.boolean(),
});

export type EarnDepositSlippageChoice = z.infer<typeof earnDepositSlippageChoiceSchema>;

/**
 * The tolerance a deposit opens on: Jupiter's default for a swap, else the strategy's own
 * default. Undefined when the strategy's builder takes no tolerance and nothing is swapped, so
 * the section asks for none and the intent carries none.
 *
 * @param strategy - The strategy deposited into.
 * @param swap - Whether the deposit funds through a swap.
 * @returns The default tolerance in basis points, when one applies.
 */
export function defaultDepositSlippageBps(
  strategy: Pick<EarnStrategy, "depositSlippage">,
  swap: boolean
): number | undefined {
  return swap ? EARN_SWAP_DEFAULT_SLIPPAGE_BPS : strategy.depositSlippage?.defaultToleranceBps;
}

/**
 * The tolerance a deposit sends. A choice holds only while the deposit funds the way it was
 * chosen for, so one made for a swap never carries over to a direct deposit, whichever change
 * (token, wallet, a balance read) switched it; otherwise the default for how it funds applies.
 *
 * @param strategy - The strategy deposited into.
 * @param chosen - The tolerance as chosen; null takes the default.
 * @param swap - Whether the deposit funds through a swap.
 * @returns The choice the control shows and the basis points sent, both undefined when none
 *   applies, and whether the choice is outside the API's range, which blocks Review.
 */
export function depositSlippageOf(
  strategy: Pick<EarnStrategy, "depositSlippage">,
  chosen: EarnDepositSlippageChoice | null,
  swap: boolean
): { choice: EarnSlippageChoice | undefined; bps: number | undefined; invalid: boolean } {
  let choice: EarnSlippageChoice | undefined;
  if (chosen !== null && chosen.swap === swap) {
    choice = chosen.choice;
  } else {
    const defaultBps = defaultDepositSlippageBps(strategy, swap);
    if (defaultBps !== undefined)
      choice = earnSlippageChoice(defaultBps, EARN_SLIPPAGE_PRESETS_BPS);
  }
  if (choice === undefined) return { choice, bps: undefined, invalid: false };
  const bps = earnSlippageBps(choice, EARN_SLIPPAGE_RANGE_BPS);
  return { choice, bps, invalid: bps === undefined };
}

type DepositIntent = Extract<OperationIntent, { kind: "earn.deposit" }>;

/**
 * The deposit SDP is asked to prepare, and the fingerprint its retry key is claimed under: every
 * input that shapes the request, so a retry of the same request reuses its key and any change
 * claims a new one. The fingerprint keeps the shape the deposit dialog claimed keys under, so a
 * preparation retained before this section shipped still retries under its key.
 *
 * @param projectId - The project the request runs in.
 * @param request.strategyId - The strategy deposited into.
 * @param request.walletId - The custody wallet that pays.
 * @param request.amount - The token paid with and how much of it.
 * @param request.slippageBps - The tolerance sent; undefined sends none.
 * @returns The intent and its fingerprint.
 */
export function earnDepositRequest(
  projectId: string | undefined,
  request: {
    strategyId: string;
    walletId: string;
    amount: { mint: string; value: string };
    slippageBps: number | undefined;
  }
): { intent: DepositIntent; fingerprint: string } {
  const intent: DepositIntent = {
    kind: "earn.deposit",
    strategyId: request.strategyId,
    source: { walletId: request.walletId },
    amount: request.amount,
  };
  // A strategy whose builder takes no tolerance, paid in its own token, is sent none.
  if (request.slippageBps !== undefined) intent.slippageBps = request.slippageBps;
  const fingerprint = JSON.stringify([
    projectId,
    "prepare",
    "deposit",
    request.strategyId,
    request.walletId,
    request.amount.mint,
    false,
    request.amount.value,
    false,
    "token",
    // The tolerance sent, never how it was entered: the 0.5% preset and a custom "0.5" are one
    // request and claim one key.
    request.slippageBps === undefined ? null : String(request.slippageBps),
    null,
  ]);
  return { intent, fingerprint };
}
