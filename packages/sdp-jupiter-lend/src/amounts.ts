import { acceptTokenAmount, TokenAmountError, tokenAmountRefusalMessage } from "@sdp/solana/amount";
import { SdpJupiterLendError } from "./errors";

export function toAtoms(field: string, value: string, decimals = 6): bigint {
  try {
    return acceptTokenAmount(value, decimals, { positive: true }).baseUnits;
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    throw new SdpJupiterLendError(
      "INVALID_AMOUNT",
      tokenAmountRefusalMessage(field, error.reason, decimals)
    );
  }
}

export function fromAtoms(value: bigint, decimals = 6): string {
  const digits = value.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const rawFraction = digits.slice(-decimals);
  let fractionEnd = rawFraction.length;
  while (fractionEnd > 0 && rawFraction.charCodeAt(fractionEnd - 1) === 48) {
    fractionEnd -= 1;
  }
  const fraction = rawFraction.slice(0, fractionEnd);
  return fraction ? `${whole}.${fraction}` : whole;
}
