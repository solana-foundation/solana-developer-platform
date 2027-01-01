/**
 * Canonical length-prefixed encoding of scope parts — the string a provider
 * request id or idempotency record key is hashed from (ADR 0009): each part is
 * spelled `<length>:<part>`, fields joined with `|`.
 *
 * The invariant this module carries, formally verified with LemmaScript: the
 * encoding is injective — no combination of parts can be rearranged into
 * another's encoding. `deriveProviderRequestId` depends on it so that two
 * distinct (scope, key) tuples can never derive the same request id: a
 * credential-scoped record key never matches across credentials, and a payout
 * run's key never lands on another run's row. The contract is stated against
 * {@link decodeLengthPrefixed}, the readable counterpart below, and proven
 * over every possible input:
 *
 * ```
 * lsc check --backend=dafny apps/sdp-api/src/lib/length-prefix.ts
 * ```
 *
 * (`lsc` is the LemmaScript CLI; the proof lives beside this file in
 * `length-prefix.dfy`, checked additions-only against the generated
 * `length-prefix.dfy.gen`. Hashing the material with SHA-256 is outside the
 * verified model and rests on SHA-256's collision resistance.)
 */

/**
 * Joins `parts` as `<length>:<part>` fields separated by `|`. The length
 * prefix is what makes the split back into parts unambiguous: a field's part
 * occupies exactly its `<length>` characters after the colon, so no separator
 * inside a part can be mistaken for a field boundary and no other split of
 * the material parses to the same parts.
 */
//@ pure
export function encodeLengthPrefixed(parts: readonly string[]): string {
  //@ verify
  //@ ensures decodeLengthPrefixed(\result) === parts
  //@ decreases parts.length
  if (parts.length === 0) return "";
  const head = `${parts[0].length}:${parts[0]}`;
  if (parts.length === 1) return head;
  return `${head}|${encodeLengthPrefixed(parts.slice(1))}`;
}

/**
 * The encoder's counterpart: splits material written by
 * {@link encodeLengthPrefixed} back into its parts. Defined total — material
 * that is not a well-formed encoding decodes to a one-element result holding
 * the input — so the encoder's contract can be stated against it. Used by the
 * verification and by `length-prefix.test.ts`, never to parse caller data.
 */
//@ pure
export function decodeLengthPrefixed(material: string): string[] {
  //@ verify
  //@ decreases material.length
  if (material.length === 0) return [];
  const digits = digitRun(material, 0);
  if (digits === 0 || digits >= material.length) return [material];
  const partLength = parseDigits(material.slice(0, digits));
  if (partLength < 0 || digits + 1 + partLength > material.length) return [material];
  const part = material.slice(digits + 1, digits + 1 + partLength);
  if (digits + 1 + partLength === material.length) return [part];
  if (material[digits + 1 + partLength] !== "|") return [material];
  return [part].concat(decodeLengthPrefixed(material.slice(digits + 2 + partLength)));
}

/** The length of the run of ASCII digits in `s` starting at `i`. */
//@ pure
function digitRun(s: string, i: number): number {
  //@ verify
  //@ inline-ensures
  //@ requires 0 <= i
  //@ requires i <= s.length
  //@ ensures 0 <= \result
  //@ ensures i + \result <= s.length
  //@ decreases s.length - i
  if (i >= s.length) return 0;
  const code = s.charCodeAt(i);
  if (code < 48 || code > 57) return 0;
  return 1 + digitRun(s, i + 1);
}

/**
 * The value of a run of ASCII digits, most significant first — an encoding's
 * length field. Beyond the digit run's length the value is unconstrained, so
 * the function is total; the encoder's proof only reads it on digit strings.
 */
//@ pure
function parseDigits(digits: string): number {
  //@ verify
  //@ decreases digits.length
  if (digits.length === 0) return 0;
  return (
    10 * parseDigits(digits.slice(0, digits.length - 1)) +
    (digits.charCodeAt(digits.length - 1) - 48)
  );
}
