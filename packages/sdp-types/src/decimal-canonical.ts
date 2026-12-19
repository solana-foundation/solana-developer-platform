/**
 * The canonical decimal spelling behind Idempotency-Key fingerprints,
 * extracted from `idempotency.ts` behavior-preservingly and isolated here so
 * it can be formally verified with LemmaScript: `lsc check` machine-checks
 * every claim below against the Dafny backend (the file is registered in
 * `LemmaScript-files.txt` at the repo root). See
 * `docs/verification/decimal-canonical-form.md` for the statement and what it
 * underwrites.
 *
 * The module has three layers:
 *
 * 1. `model*` functions: pure, recursive counterparts of the loop
 *    implementation — the specification. Spec only, never called at runtime.
 * 2. The production implementation (loops, no recursion), each helper
 *    carrying a checked `ensures` bridge to its model.
 * 3. Two theorem functions whose `ensures` clauses are the verified claims.
 *
 * The `model*` and `theorem*` functions are used only by the `//@` contract
 * comments, which the linter cannot see — the Dafny verifier checks them
 * instead. biome.json disables the unused-symbol rules for this file alone.
 */

// ---------------------------------------------------------------------------
// Verification model.
// ---------------------------------------------------------------------------

/** The `integer` member of `[integer, fraction] = value.split(".")`. */
//@ verify
//@ decreases value.length
function modelIntegerPart(value: string): string {
  if (value.length !== 0 && value[0] !== ".") {
    return value[0] + modelIntegerPart(value.slice(1));
  }
  return "";
}

/** The `fraction` member of `[integer, fraction] = value.split(".")`. */
//@ verify
//@ decreases value.length
function modelFractionPart(value: string): string {
  if (value.length !== 0 && value[0] !== ".") {
    return modelFractionPart(value.slice(1));
  }
  if (value.length !== 0) {
    return modelIntegerPart(value.slice(1));
  }
  return "";
}

//@ verify
function isAsciiDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}

/** A leading zero goes only while a digit follows it, so "0" and "0x" keep theirs. */
//@ verify
//@ decreases integer.length
function modelStripLeadingZeros(integer: string): string {
  if (2 <= integer.length && integer[0] === "0" && isAsciiDigit(integer[1])) {
    return modelStripLeadingZeros(integer.slice(1));
  }
  return integer;
}

/** Trailing fraction zeroes go, even the last one, so "1.0" is "1". */
//@ verify
//@ decreases fraction.length
function modelStripTrailingZeros(fraction: string): string {
  if (1 <= fraction.length && fraction[fraction.length - 1] === "0") {
    return modelStripTrailingZeros(fraction.slice(0, fraction.length - 1));
  }
  return fraction;
}

//@ verify
function modelNormalizeDecimalString(value: string): string {
  const integer = modelStripLeadingZeros(modelIntegerPart(value));
  const fraction = modelStripTrailingZeros(modelFractionPart(value));
  const normalizedInteger = integer === "" ? "0" : integer;
  return fraction === "" ? normalizedInteger : `${normalizedInteger}.${fraction}`;
}

//@ verify
function modelIntegerCore(value: string): string {
  return modelStripLeadingZeros(modelIntegerPart(value));
}

//@ verify
function modelFractionCore(value: string): string {
  return modelStripTrailingZeros(modelFractionPart(value));
}

/** The integer component of the canonical spelling: an empty integer spells as "0". */
//@ verify
function modelCanonicalInteger(value: string): string {
  const core = modelIntegerCore(value);
  return core === "" ? "0" : core;
}

// ---------------------------------------------------------------------------
// Production implementation, each helper bridged to its model by a checked
// `ensures`.
// ---------------------------------------------------------------------------

//@ verify
//@ ensures \result === modelIntegerPart(value)
function decimalIntegerPart(value: string): string {
  let end = 0;
  while (end < value.length && value[end] !== ".") {
    //@ invariant 0 <= end && end <= value.length
    //@ invariant modelIntegerPart(value) === value.slice(0, end) + modelIntegerPart(value.slice(end))
    end += 1;
  }
  return value.slice(0, end);
}

//@ verify
//@ ensures \result === modelFractionPart(value)
function decimalFractionPart(value: string): string {
  let begin = 0;
  while (begin < value.length && value[begin] !== ".") {
    //@ invariant 0 <= begin && begin <= value.length
    //@ invariant modelFractionPart(value) === modelFractionPart(value.slice(begin))
    begin += 1;
  }
  if (begin === value.length) {
    return "";
  }
  let end = begin + 1;
  while (end < value.length && value[end] !== ".") {
    //@ invariant begin + 1 <= end && end <= value.length
    //@ invariant modelIntegerPart(value.slice(begin + 1)) === value.slice(begin + 1, end) + modelIntegerPart(value.slice(end))
    end += 1;
  }
  return value.slice(begin + 1, end);
}

//@ verify
//@ ensures \result === modelStripLeadingZeros(integer)
function stripLeadingZeros(integer: string): string {
  let start = 0;
  while (start + 1 < integer.length && integer[start] === "0" && isAsciiDigit(integer[start + 1])) {
    //@ invariant 0 <= start && start <= integer.length
    //@ invariant modelStripLeadingZeros(integer) === modelStripLeadingZeros(integer.slice(start))
    start += 1;
  }
  return integer.slice(start);
}

//@ verify
//@ ensures \result === modelStripTrailingZeros(fraction)
function stripTrailingZeros(fraction: string): string {
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") {
    //@ invariant 0 <= end && end <= fraction.length
    //@ invariant modelStripTrailingZeros(fraction) === modelStripTrailingZeros(fraction.slice(0, end))
    end -= 1;
  }
  return fraction.slice(0, end);
}

/**
 * A decimal string's canonical spelling, without rounding or passing through a
 * float: no leading integer zeroes, no trailing fraction zeroes, no bare point.
 * `"1.0"`, `"01"` and `"1"` are one amount. The API's Idempotency-Key
 * fingerprints and the dashboard's browser keys both spell amounts with it, so
 * one intent gets one key on either side.
 */
//@ verify
//@ ensures \result === modelNormalizeDecimalString(value)
export function normalizeDecimalString(value: string): string {
  const integer = stripLeadingZeros(decimalIntegerPart(value));
  const fraction = stripTrailingZeros(decimalFractionPart(value));
  const normalizedInteger = integer || "0";
  return fraction === "" ? normalizedInteger : `${normalizedInteger}.${fraction}`;
}

// ---------------------------------------------------------------------------
// Theorems (proved over the models; the checked bridges carry them to the
// code).
// ---------------------------------------------------------------------------

/**
 * THEOREM 1 (canonical form). Re-normalizing never changes the text: the
 * canonical spelling is a fixed point, so normalizing at ingress and again at
 * fingerprint time cannot disagree.
 */
//@ verify
//@ ensures modelNormalizeDecimalString(modelNormalizeDecimalString(value)) === modelNormalizeDecimalString(value)
function theoremNormalizeIsIdempotent(value: string): boolean {
  return true;
}

/**
 * THEOREM 2 (one amount, one key). Two spellings normalize equal exactly when
 * their digit cores agree, so "1.0", "01" and "1" share one fingerprint while
 * "1.01" never collides with "1".
 */
//@ verify
//@ ensures modelNormalizeDecimalString(a) === modelNormalizeDecimalString(b) <==> modelCanonicalInteger(a) === modelCanonicalInteger(b) && modelFractionCore(a) === modelFractionCore(b)
function theoremNormalizeEquivalence(a: string, b: string): boolean {
  return true;
}
