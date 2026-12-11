// Rate truncation for the Kamino integration, isolated as a pure module so it
// can carry its own machine-checked proof (see ./README.md and
// apy-truncate.dfy). Behavior is identical to the original inline helpers in
// `client.ts`; the bodies are rewritten only to stay inside the verified
// fragment (string surgery, no spread arrays, no regex outside the one
// declared extern).
//
// The invariant is directional: **SDP never quotes a rate above the one the
// provider reported.**

//@ option safe-slice true

/**
 * Plain decimal, NO exponent — the shape `truncateKaminoApy` can slice.
 *
 * Deliberately narrower than what Kamino's numeric strings can be (see
 * `kaminoUsd` in `./client.ts`): a rate is truncated by string surgery, so
 * `1e-7` has no digit at the position the slice would cut and must be refused
 * rather than mis-read. Every `apy` observed on the live shelf is plain
 * decimal.
 */
//@ skip
const KAMINO_PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * Whether `s` is a plain decimal with an optional sign and no exponent —
 * `KAMINO_PLAIN_DECIMAL`'s grammar. The regex itself is outside the verified
 * fragment; callers reason over this deterministically.
 */
function isPlainDecimalRate(s: string): boolean {
  //@ extern
  return KAMINO_PLAIN_DECIMAL.test(s);
}

/**
 * THE ONE TRUSTED STEP of the proof: states that on TRIMMED strings the
 * plain-decimal regex and the ghost grammar (`Grammar` in the `.dfy` proof
 * additions) coincide. `//@ extern` emits it as a Dafny axiom declaration;
 * the biconditional itself is an added `ensures` on that declaration in
 * `apy-truncate.dfy` (proof additions may not declare `{:axiom}` functions of
 * their own, and a self-referential clause on `isPlainDecimalRate`'s own
 * axiom would demand an unsatisfiable termination check). The biconditional
 * speaks only about trimmed strings because of the JS `$`-anchors-before-
 * trailing-newline quirk. Never called at runtime — the regex stays outside
 * the verified fragment, and this function exists for the proof only.
 */
// biome-ignore lint/correctness/noUnusedVariables: proof-only axiom carrier — never called at runtime; the bridge is consumed by apy-truncate.dfy
// biome-ignore lint/correctness/noUnusedFunctionParameters: the axiom carries its argument for the bridge clause in apy-truncate.dfy
function plainRateBridge(s: string): boolean {
  //@ extern
  return false;
}

/** APY decimal places kept. Six is a hundredth of a basis point. */
const APY_DECIMAL_PLACES = 6;

/** Whether `s` contains a digit other than "0". */
function hasNonZeroDigit(s: string): boolean {
  //@ verify
  if (s.length === 0) return false;
  return isNonZeroDigitChar(s[0]) || hasNonZeroDigit(s.slice(1));
}

function isNonZeroDigitChar(c: string): boolean {
  //@ verify
  return (
    c === "1" ||
    c === "2" ||
    c === "3" ||
    c === "4" ||
    c === "5" ||
    c === "6" ||
    c === "7" ||
    c === "8" ||
    c === "9"
  );
}

/**
 * Add one unit at the last retained decimal place of a magnitude, carrying by
 * hand. `digits` is the integer part concatenated with the fractional part
 * padded to exactly `APY_DECIMAL_PLACES`, so "0012345" (0.012345) → "0012346",
 * and "0999999" (0.999999) → "1000000".
 *
 * Long addition on a string, because the whole point is that no float touches a
 * rate: `0.012345 + 0.000001` is not `0.012346` in a double. Rewritten from the
 * original spread/array form to string surgery; behavior is identical.
 */
function bumpLastPlace(digits: string): string {
  //@ verify
  //@ requires forall(i: nat, i >= digits.length || (digits[i] === "0" || digits[i] === "1" || digits[i] === "2" || digits[i] === "3" || digits[i] === "4" || digits[i] === "5" || digits[i] === "6" || digits[i] === "7" || digits[i] === "8" || digits[i] === "9"))
  //@ ensures \result.length >= digits.length
  if (digits.length === 0) return "1";
  const last = digits.length - 1;
  const head = digits.slice(0, last);
  const tail = digits[last];
  if (tail === "9") return `${bumpLastPlace(head)}0`;
  return `${head}${incrementDigit(tail)}`;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: long addition by hand — one arm per digit character, kept for the LemmaScript proof
function incrementDigit(c: string): string {
  //@ verify
  return c === "0"
    ? "1"
    : c === "1"
      ? "2"
      : c === "2"
        ? "3"
        : c === "3"
          ? "4"
          : c === "4"
            ? "5"
            : c === "5"
              ? "6"
              : c === "6"
                ? "7"
                : c === "7"
                  ? "8"
                  : c === "8"
                    ? "9"
                    : "0";
}

/**
 * Remove a maximal run of "0" at the end of `s` and, when that run is
 * immediately preceded by ".", the dot too — `.replace(/\.?0+$/, "")`.
 * Recursive form of the original loop; behavior is identical.
 */
function trimTrailingZeros(s: string): string {
  //@ verify
  //@ ensures \result.length <= s.length
  //@ decreases s.length
  if (s.length > 0 && s[s.length - 1] === "0") {
    return trimTrailingZeros(s.slice(0, s.length - 1));
  }
  if (s.length > 0 && s[s.length - 1] === ".") {
    return s.slice(0, s.length - 1);
  }
  return s;
}

/**
 * Kamino sends rates as decimal strings up to 21 places
 * (`"0.05925349346419595"`). Cut them to `APY_DECIMAL_PLACES` by STRING
 * SURGERY, never by `Number()` — the package rule is that no float touches a
 * rate, and a round-trip through a double silently re-renders the tail it
 * cannot hold.
 *
 * The invariant is directional, not "truncate": **SDP never quotes a rate above
 * the one the provider reported.** For a positive rate that means dropping the
 * tail. For a NEGATIVE rate — four vaults on the current shelf report one, and a
 * vault genuinely losing value must not be shown as flat — dropping the tail
 * moves the number UP (`-0.0123456789` → `-0.012345`, and a sub-precision loss
 * → `0`), which is the opposite of the invariant. So a negative value with a
 * non-zero discarded tail is floored AWAY from zero instead: `-0.012346`, and
 * `-0.0000000001` → `-0.000001`, the smallest loss this precision can express.
 * A negative value whose tail is all zeros is already exact and is left alone.
 *
 * Anything unparseable answers undefined, which renders as "no rate yet" rather
 * than a fabricated 0%.
 */
export function truncateKaminoApy(value: string | null | undefined): string | undefined {
  //@ verify
  const trimmed = value?.trim();
  if (!trimmed || !isPlainDecimalRate(trimmed)) {
    return undefined;
  }
  const point = trimmed.indexOf(".");
  if (point === -1) {
    return trimmed;
  }

  const negative = trimmed.startsWith("-");
  const magnitude = negative ? trimmed.slice(1) : trimmed;
  const pointInMagnitude = magnitude.indexOf(".");
  const whole = magnitude.slice(0, pointInMagnitude);
  const fraction = magnitude.slice(pointInMagnitude + 1);
  // JS slice clamps, so `kept` is `fraction` zero-padded to exactly
  // APY_DECIMAL_PLACES digits and `discarded` is the tail plus padding.
  // Same digits as the original kept + "0".repeat(...) form.
  const paddedFraction = `${fraction}00000`;
  const kept = paddedFraction.slice(0, APY_DECIMAL_PLACES);
  const discarded = paddedFraction.slice(APY_DECIMAL_PLACES);

  let digits = `${whole}${kept}`;
  if (negative && hasNonZeroDigit(discarded)) {
    digits = bumpLastPlace(digits);
  }

  const cut = digits.length - APY_DECIMAL_PLACES;
  const rebuilt = trimTrailingZeros(`${digits.slice(0, cut)}.${digits.slice(cut)}`);
  // A positive value smaller than the retained precision cuts to "" or "0";
  // report the zero rather than an empty string or a signed zero.
  return rebuilt === "" || rebuilt === "0" ? "0" : `${negative ? "-" : ""}${rebuilt}`;
}
