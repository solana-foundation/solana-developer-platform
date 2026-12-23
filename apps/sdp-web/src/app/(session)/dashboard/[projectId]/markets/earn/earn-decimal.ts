import { sumSignedDecimalAmounts } from "@sdp/payments/decimal";
import { AmountError, compareDecimalAmounts, isDecimalString } from "@sdp/solana/amount";
import { normalizeDecimalString } from "@sdp/types/decimal-normalize";

/**
 * `compareDecimalAmounts` with the fail-soft contract the money surfaces need.
 *
 * The shared comparator THROWS `AmountError` on a non-decimal input, and these
 * call sites read provider-supplied strings during render — a lane ceiling the
 * API returned malformed would crash the withdraw modal while a reader is
 * trying to exit a position. ADR 0002 (money out beats money off) forbids that,
 * so an unparseable side answers `undefined` and every caller treats "cannot
 * compare" as "do not offer", never as a pass.
 */
export function compareUnsignedDecimals(left: string, right: string): -1 | 0 | 1 | undefined {
  if (!isDecimalString(left.trim()) || !isDecimalString(right.trim())) return undefined;
  try {
    // Compare the amounts the form sends. Trailing zeros alone can overflow
    // a fixed point and make a real balance look unavailable.
    const ordering = compareDecimalAmounts(
      normalizeDecimalString(left.trim()),
      normalizeDecimalString(right.trim())
    );
    if (ordering === 0) return 0;
    return ordering < 0 ? -1 : 1;
  } catch (error) {
    // A pasted decimal can exceed the fixed-point range before form validation.
    if (error instanceof AmountError) return undefined;
    throw error;
  }
}

/**
 * Whether the value parses as an unsigned decimal AND is strictly above zero.
 *
 * Every money surface answers the same question — a balance of "0" offers
 * nothing to deposit or withdraw, and an unparseable one offers even less — so
 * the comparison against "0" is spelled once. An unparseable value is NOT
 * positive, which is the fail-closed answer.
 */
export function isPositiveDecimal(value: string): boolean {
  return compareUnsignedDecimals(value, "0") === 1;
}

/**
 * A wire decimal that can be compared, else undefined. Provider-supplied figures are not trusted
 * to compare, so an unparseable one ranks as unknown (last in `sortByOptionalDecimal`).
 *
 * @param value - The figure as it came over the wire.
 * @returns The value when it compares, otherwise undefined.
 */
export function knownWireDecimal(value: string | undefined): string | undefined {
  return value !== undefined && compareUnsignedDecimals(value, "0") !== undefined
    ? value
    : undefined;
}

/** Add provider decimal strings without routing money through a JavaScript float. */
export function sumDecimalStrings(values: readonly string[]): string | undefined {
  return values.every(isDecimalString) ? sumSignedDecimalAmounts(values) : undefined;
}

/**
 * Order items by an optional decimal string: unknown values always sort last,
 * ties resolve by original position, and comparable values order by the
 * requested direction. Returns a new array; the input is not mutated. The
 * comparison is fail-soft like `compareUnsignedDecimals` itself — a value
 * that cannot be compared at sort time counts as a tie, never a crash. What
 * counts as "unknown" is the caller's decision: pass a `valueFor` that
 * answers `undefined` for every value it does not vouch for.
 */
export function sortByOptionalDecimal<Item>(
  items: readonly Item[],
  valueFor: (item: Item) => string | undefined,
  direction: "ascending" | "descending"
): Item[] {
  return items
    .map((item, index) => ({ index, item, value: valueFor(item) }))
    .sort((left, right) => {
      if (left.value === undefined && right.value === undefined) return left.index - right.index;
      if (left.value === undefined) return 1;
      if (right.value === undefined) return -1;

      const order = compareUnsignedDecimals(left.value, right.value) ?? 0;
      if (order === 0) return left.index - right.index;
      return direction === "ascending" ? order : -order;
    })
    .map(({ item }) => item);
}
