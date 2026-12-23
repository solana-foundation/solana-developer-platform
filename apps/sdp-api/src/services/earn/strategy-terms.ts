import {
  AmountError,
  acceptTokenAmount,
  decimalScale,
  formatDecimalAmount,
  parseDecimalAmount,
  TokenAmountError,
} from "@sdp/solana/amount";
import { EARN_PREPARATION_REFUSAL, EARN_SWAP_MAX_SLIPPAGE_BPS } from "@sdp/types/earn";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { AppError, badRequest } from "@/lib/errors";
import { invalidField } from "@/lib/field-errors";

/** Check the requested token amount before exposure arithmetic or conversion to shares. */
export function assertStrategyTokenAmount(
  amount: { mint: string; value: string },
  direction: "deposit" | "withdraw"
): void {
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(amount.mint);
  if (token === undefined) {
    // Catalogue sync admits only known deposit tokens. Older positions can
    // still exit using their live value and the share mint's actual scale.
    if (direction === "withdraw") return;
    throw invalidField(
      "amount.mint",
      "invalid_value",
      "This strategy's deposit token is unsupported."
    );
  }
  try {
    acceptTokenAmount(amount.value, token.decimals, { positive: true });
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    if (error.reason === "too_precise")
      throw invalidField(
        "amount.value",
        error.reason,
        `${token.symbol} supports up to ${token.decimals} decimal places.`
      );
    if (error.reason === "out_of_range")
      throw invalidField(
        "amount.value",
        error.reason,
        `This amount is too large for ${token.symbol}.`
      );
    throw invalidField("amount.value", "invalid_value", error.message);
  }
}

/** A readable quote whose protected minimum would round down to zero. */
export class StrategyOutputTooSmallError extends AppError {
  constructor() {
    super("BAD_REQUEST", "Use a larger amount for slippage protection.");
    this.name = "StrategyOutputTooSmallError";
  }
}

/** Quantize a displayed quote at its actual mint scale, rounding protection down. */
export function strategyOutputFloor(value: string, decimals: number, slippageBps: number): string {
  if (
    !Number.isInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > EARN_SWAP_MAX_SLIPPAGE_BPS
  ) {
    throw badRequest(`slippageBps must be between 0 and ${EARN_SWAP_MAX_SLIPPAGE_BPS}`);
  }
  const units = parseDecimalAmount(value, decimals);
  const floor = (units * BigInt(10_000 - slippageBps)) / 10_000n;
  if (floor <= 0n) throw new StrategyOutputTooSmallError();
  return formatDecimalAmount(floor, decimals);
}

/** Size a token-denominated exit at mint precision without rounding shares up. */
export function strategySharesForTokenAmount(input: {
  shares: string;
  tokenValue: string;
  tokenAmount: string;
  shareDecimals: number;
}): string {
  const valueScale = decimalScale(input.tokenValue);
  let value = parseDecimalAmount(input.tokenValue, valueScale);
  const scale = Math.max(valueScale, decimalScale(input.tokenAmount));
  let amount: bigint;
  try {
    if (scale > valueScale) value = parseDecimalAmount(input.tokenValue, scale);
    amount = parseDecimalAmount(input.tokenAmount, scale);
  } catch (error) {
    if (error instanceof AmountError)
      throw badRequest("Withdrawal token amount is out of range or has unsupported precision");
    throw error;
  }
  if (value <= 0n || amount <= 0n)
    throw badRequest("Withdrawal and position values must be positive");
  if (amount > value)
    throw badRequest(
      "This amount exceeds your current position value. Enter a smaller amount or withdraw all your shares.",
      { reason: EARN_PREPARATION_REFUSAL.withdrawalLimit }
    );
  const shares = parseDecimalAmount(input.shares, input.shareDecimals);
  const units = (shares * amount) / value;
  if (units <= 0n) throw badRequest("Withdrawal is smaller than one strategy share unit");
  return formatDecimalAmount(units, input.shareDecimals);
}
