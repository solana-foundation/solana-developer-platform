import { acceptTokenAmount, TokenAmountError, tokenAmountRefusalMessage } from "@sdp/solana/amount";
import BN from "bn.js";
import { SdpJupiterLendError } from "./errors";

export function toAtoms(field: string, value: string, decimals = 6): BN {
  let baseUnits: bigint;
  try {
    ({ baseUnits } = acceptTokenAmount(value, decimals, { positive: true }));
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    throw new SdpJupiterLendError(
      "INVALID_AMOUNT",
      tokenAmountRefusalMessage(field, error.reason, decimals)
    );
  }
  return new BN(baseUnits.toString());
}

export function fromAtoms(value: BN | bigint, decimals = 6): string {
  const digits = value.toString(10).padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const rawFraction = digits.slice(-decimals);
  let fractionEnd = rawFraction.length;
  while (fractionEnd > 0 && rawFraction.charCodeAt(fractionEnd - 1) === 48) {
    fractionEnd -= 1;
  }
  const fraction = rawFraction.slice(0, fractionEnd);
  return fraction ? `${whole}.${fraction}` : whole;
}
