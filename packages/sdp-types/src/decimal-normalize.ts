/**
 * Canonical spellings for decimal money amounts, isolated for formal
 * verification with LemmaScript (`lsc check --backend=dafny`).
 *
 * `normalizeDecimalString` moved here verbatim from `./idempotency.ts`, which
 * now points importers here (`@sdp/types/decimal-normalize`). Two
 * behavior-preserving adjustments make the implementation verifiable in the
 * toolchain's fragment (both proven equivalent by the module's tests and by
 * the proof's own case analysis):
 *
 * 1. `value.split(".")` is axiomatized in the Dafny model (only its result
 *    length is specified), so the split is spelled as `indexOf` + `slice`,
 *    which have exact models. The original destructuring kept only the first
 *    two segments — the integer and the segment between the first and second
 *    dot — so the spelling reproduces exactly that: `tail.indexOf(".")` finds
 *    the second dot and everything past it is dropped. For every string the
 *    two spellings agree.
 * 2. Reading `integer[start + 1]` out of bounds yields `undefined`, which
 *    `isAsciiDigit` maps to `false`; the guard `start < integer.length`
 *    short-circuits to the same `false` where the read would go out of
 *    bounds, and `isDigitAt` re-checks the bound explicitly.
 *
 * The verified invariant — "one intent gets one key" — is stated as the
 * function's `//@ ensures` contract below, together with lemmas in
 * `decimal-normalize.dfy` that carry its fixed-point and quantified clauses
 * (Dafny checks even a function's own postcondition calls against a
 * `decreases` measure, and a fixed-point clause admits none — a fixed point
 * makes every measure stand still). See
 * `packages/sdp-types/VERIFICATION.md` for what is proven and how to re-run.
 */

//@ backend dafny

/**
 * Whether the character at `index` of `value` is a decimal digit `0`-`9`.
 * Out-of-range positions have no digit.
 */
function isDigitAt(value: string, index: number): boolean {
  //@ verify
  //@ inline-ensures
  //@ requires 0 <= index
  //@ ensures \result == (index < value.length && value[index] >= "0" && value[index] <= "9")
  return index < value.length && value[index] >= "0" && value[index] <= "9";
}

/**
 * A decimal string's canonical spelling, without rounding or passing through a
 * float: no leading integer zeroes, no trailing fraction zeroes, no bare point.
 * `"1.0"`, `"01"` and `"1"` are one amount. The API's Idempotency-Key
 * fingerprints and the dashboard's browser keys both spell amounts with it, so
 * one intent gets one key on either side.
 *
 * A spelling the amount schema would reject is canonicalized mechanically, not
 * repaired: only the segment between the first two dots survives, so
 * `"1.2.3"` maps to `"1.2"`. That is exactly what the original `split(".")`
 * destructuring did — kept byte-for-byte, garbage included, so a fingerprint
 * or browser key stored by an earlier release still matches on replay.
 */
export function normalizeDecimalString(value: string): string {
  //@ verify
  //@ pure
  //@ inline-ensures
  //
  // A valid decimal spelling (the amount schema's `^\d+(\.\d+)?$`) maps to a
  // canonical spelling of the same amount. The invariant's other three
  // clauses — the result is always a fixed point, and for valid spellings
  // equal outputs mean equal amounts and conversely — are the Dafny lemmas
  // `LFunctionFixedPoint` and `LFunctionOneIntentOneKey` in
  // `decimal-normalize.dfy`: Dafny checks a function's own postcondition
  // calls against a `decreases` measure, and a fixed-point clause admits
  // none.
  //@ ensures isDecimalSpelling(value) ==> isCanonicalDecimal(\result)
  //@ ensures isDecimalSpelling(value) ==> decimalValue(\result) === decimalValue(value)
  //@ type start nat
  //@ type end nat
  const dot = value.indexOf(".");
  const integer = dot === -1 ? value : value.slice(0, dot);
  // The original destructured `value.split(".")` and kept only the second
  // segment, so a second dot drops everything after it: "1.2.3" canonicalizes
  // to "1.2". Reproduced exactly so no stored fingerprint ever drifts.
  const tail = dot === -1 ? "" : value.slice(dot + 1);
  const nextDot = tail.indexOf(".");
  const fraction = nextDot === -1 ? tail : tail.slice(0, nextDot);
  let start = 0;
  while (start < integer.length && integer[start] === "0" && isDigitAt(integer, start + 1)) {
    //@ invariant start <= integer.length
    start = start + 1;
  }
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") {
    //@ invariant end <= fraction.length
    end = end - 1;
  }
  const normalizedInteger = integer.slice(start) || "0";
  const normalizedFraction = fraction.slice(0, end);
  return normalizedFraction === ""
    ? normalizedInteger
    : `${normalizedInteger}.${normalizedFraction}`;
}
