//@ option string-semantics javascript-utf16
//@ option dafny-library local

// Extracted from `idempotency.ts` and formally verified with LemmaScript
// (Dafny backend). `idempotency-decimal.dfy` beside this file holds the proof;
// `docs/testing/verified-decimal-canonicalization.md` explains what was proven
// and how to re-run it.

function isAsciiDigit(character: string): boolean {
  //@ verify
  //@ requires character.length === 1
  //@ ensures \result <==> ("0" <= character && character <= "9")
  return character >= "0" && character <= "9";
}

/**
 * A decimal string's canonical spelling, without rounding or passing through a
 * float: no leading integer zeroes, no trailing fraction zeroes, no bare point.
 * `"1.0"`, `"01"` and `"1"` are one amount. The API's Idempotency-Key
 * fingerprints and the dashboard's browser keys both spell amounts with it, so
 * one intent gets one key on either side.
 *
 * Formally verified: the result always equals `CanonicalSpelling(value)`, a
 * fully defined spec function; the proof also pins that it is a fixed point
 * (normalizing twice changes nothing) and that two different amounts never
 * render to one spelling. See the `.dfy` file beside this module.
 */
export function normalizeDecimalString(value: string): string {
  //@ verify
  //@ ensures \result === CanonicalSpelling(value)
  const dot = value.indexOf(".");
  const integer = dot === -1 ? value : value.slice(0, dot);
  const nextDot = dot === -1 ? -1 : value.indexOf(".", dot + 1);
  const fraction =
    dot === -1 ? "" : nextDot === -1 ? value.slice(dot + 1) : value.slice(dot + 1, nextDot);
  let start = 0;
  while (
    start < integer.length &&
    integer[start] === "0" &&
    start + 1 < integer.length &&
    isAsciiDigit(integer[start + 1])
  ) {
    //@ invariant 0 <= start && start <= integer.length
    //@ invariant CanonicalInt(integer) === CanonicalIntWithin(integer, start)
    //@ decreases integer.length - start
    start += 1;
  }
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") {
    //@ invariant 0 <= end && end <= fraction.length
    //@ invariant StripTrailingZeros(fraction) === StripTrailingWithin(fraction, end)
    //@ decreases end
    end -= 1;
  }
  const normalizedInteger = integer.slice(start) || "0";
  const normalizedFraction = fraction.slice(0, end);
  return normalizedFraction === ""
    ? normalizedInteger
    : `${normalizedInteger}.${normalizedFraction}`;
}
