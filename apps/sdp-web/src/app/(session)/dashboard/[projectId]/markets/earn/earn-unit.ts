import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";

/** What an amount counts in: one token, or dollars across several USD stablecoins. */
export type EarnUnit = { readonly mint: string } | "USD";

/** A total in one unit, undefined while any part of it is unknown. */
export interface EarnUnitTotal {
  readonly unit: EarnUnit;
  readonly value: string | undefined;
}

/**
 * Whether the static catalogue names this mint a USD stablecoin. Earn counts one as dollars at
 * face value, and only on this word: neither a position nor a movement carries a price, and anyone
 * can mint a token called USDC.
 *
 * @param mint - The token's mint.
 * @returns Whether its amounts count in dollars.
 */
export function isWellKnownUsdStableMint(mint: string): boolean {
  return WELL_KNOWN_TOKEN_BY_MINT.get(mint)?.isUsdStable === true;
}

/**
 * Adds amounts up by what they count in: every USD stablecoin in one dollar total, which leads,
 * then each other token on its own, in the order they first appear.
 *
 * @param amounts - Each token's amount, signed or not, null or undefined while it is unknown.
 * @returns One total per unit, and none for no amounts.
 */
export function sumByUnit(
  amounts: readonly { readonly mint: string; readonly value: string | null | undefined }[]
): EarnUnitTotal[] {
  const valuesByUnit = new Map<string, (string | null | undefined)[]>();
  for (const { mint, value } of amounts) {
    const unit = isWellKnownUsdStableMint(mint) ? "USD" : mint;
    const values = valuesByUnit.get(unit);
    if (values) values.push(value);
    else valuesByUnit.set(unit, [value]);
  }
  return Array.from(
    valuesByUnit,
    ([unit, values]): EarnUnitTotal => ({
      unit: unit === "USD" ? unit : { mint: unit },
      value: values.every((value) => value != null) ? sumSignedDecimalAmounts(values) : undefined,
    })
  ).sort((left, right) => Number(right.unit === "USD") - Number(left.unit === "USD"));
}
