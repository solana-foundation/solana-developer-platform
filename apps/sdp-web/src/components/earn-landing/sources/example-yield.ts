/** The idle balance the example splits, in US dollars. */
export const EXAMPLE_BALANCE = 2_750_000;

/** What each side of the mix pays in a year, in percent: examples, not quotes. */
const TOKENIZED_ASSETS_RATE = 4;
const LENDING_RATE = 8;

/**
 * The rate a mix pays: each side's, weighed by its share.
 *
 * @param tokenizedShare - The percent of the balance in tokenized assets; lending has the rest.
 * @returns The yearly rate, in percent.
 */
export function mixRate(tokenizedShare: number): number {
  return (TOKENIZED_ASSETS_RATE * tokenizedShare + LENDING_RATE * (100 - tokenizedShare)) / 100;
}

/**
 * What the example balance earns in a year.
 *
 * @param tokenizedShare - The percent of the balance in tokenized assets; lending has the rest.
 * @returns The year's yield, in US dollars.
 */
export function yearlyYield(tokenizedShare: number): number {
  return (EXAMPLE_BALANCE * mixRate(tokenizedShare)) / 100;
}
