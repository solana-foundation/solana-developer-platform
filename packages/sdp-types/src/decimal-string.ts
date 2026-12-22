/**
 * Canonical spelling for decimal strings, formally verified with LemmaScript
 * (see `proof/README.md`): `normalizeDecimalString` is idempotent — applying it
 * to its own output is the identity — so an amount's canonical form is a fixed
 * point and one intent gets one key on both sides of an Idempotency-Key.
 */

//@ option safe-slice true

function isAsciiDigit(character: string | undefined): boolean {
  //@ verify
  return character !== undefined && character >= "0" && character <= "9";
}

/**
 * A decimal string's canonical spelling, without rounding or passing through a
 * float: no leading integer zeroes, no trailing fraction zeroes, no bare point.
 * `"1.0"`, `"01"` and `"1"` are one amount. The API's Idempotency-Key
 * fingerprints and the dashboard's browser keys both spell amounts with it, so
 * one intent gets one key on either side.
 */
export function normalizeDecimalString(value: string): string {
  //@ pure
  //@ verify
  //@ ensures normalizeDecimalString(normalizeDecimalString(value)) === normalizeDecimalString(value)
  const parts = value.split(".");
  const integer = parts[0] ?? "0";
  const fraction = parts[1] ?? "";
  // Index scans, not regular expressions: linear in the input whatever it holds.
  // The bounds guards spell out what JavaScript's `undefined` indexing would
  // otherwise hide, which the Dafny model needs; the observable behavior is
  // unchanged.
  let start = 0;
  // A leading zero goes only while a digit follows it, so "0" and "0x" keep theirs.
  while (
    start < integer.length &&
    integer[start] === "0" &&
    start + 1 < integer.length &&
    isAsciiDigit(integer[start + 1])
  ) {
    //@ invariant 0 <= start && start <= integer.length
    //@ invariant StripLeadingZerosFrom(integer, start) === StripLeadingZeros(integer)
    //@ decreases integer.length - start
    start += 1;
  }
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") {
    //@ invariant 0 <= end && end <= fraction.length
    //@ invariant StripTrailingZerosFrom(fraction, end) === StripTrailingZeros(fraction)
    //@ decreases end
    end -= 1;
  }
  const normalizedInteger = integer.slice(start) || "0";
  const normalizedFraction = fraction.slice(0, end);
  return normalizedFraction === ""
    ? normalizedInteger
    : `${normalizedInteger}.${normalizedFraction}`;
}
