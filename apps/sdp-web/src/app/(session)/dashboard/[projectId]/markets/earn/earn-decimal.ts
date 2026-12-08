import {
  compareDecimalAmounts,
  decimalScale,
  formatDecimalAmount,
  isDecimalString,
  parseDecimalAmount,
} from "@sdp/solana/amount";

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
  const ordering = compareDecimalAmounts(left, right);
  if (ordering === 0) return 0;
  return ordering < 0 ? -1 : 1;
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

/** Add provider decimal strings without routing money through a JavaScript float. */
export function sumDecimalStrings(values: readonly string[]): string | undefined {
  return values.every(isDecimalString) ? sumSignedDecimalStrings(values) : undefined;
}

/**
 * `sumDecimalStrings` over figures that may be negative ("-1.5"), as earnings beside a loss
 * are. The total keeps its sign; a malformed figure or an empty list answers undefined.
 */
export function sumSignedDecimalStrings(values: readonly string[]): string | undefined {
  const terms = values.map((value) => {
    const negative = value.startsWith("-");
    return { negative, magnitude: negative ? value.slice(1) : value };
  });
  if (terms.length === 0 || terms.some(({ magnitude }) => !isDecimalString(magnitude))) {
    return undefined;
  }
  const scale = terms.reduce((largest, term) => Math.max(largest, decimalScale(term.magnitude)), 0);
  const total = terms.reduce((sum, { negative, magnitude }) => {
    const amount = parseDecimalAmount(magnitude, scale);
    return negative ? sum - amount : sum + amount;
  }, 0n);
  return formatDecimalAmount(total, scale);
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
