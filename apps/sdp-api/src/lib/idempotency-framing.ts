/**
 * The length-prefixed framing {@link frameLengthPrefixedParts} uses to combine
 * a scope's parts and a caller key into one string for
 * `deriveProviderRequestId` (ADR 0009). That id is what a custody provider
 * dedupes a money movement on and what a domain row is recorded under, so two
 * different part lists must never frame to the same string: a collision would
 * make one movement dedupe into another, or one credential's key reach
 * another's row. Length-prefixing is what guarantees that - a part's length is
 * spelled out, so no combination of parts can be rearranged into another -
 * and this module states it as a contract and proves it with LemmaScript
 * (`lsc check --backend=dafny apps/sdp-api/src/lib/idempotency-framing.ts`;
 * see idempotency-framing.verification.md).
 *
 * The proof needs the inverse: {@link parseLengthPrefixedParts} reads a framed
 * string back into its parts. It is a real, total function of the format
 * (malformed input parses as `null`), kept next to the encoder so the
 * round-trip contract is checked against the code, not a paper model.
 */

/**
 * Frames an ordered part list as `length:part`, joined by `|`: the material
 * `deriveProviderRequestId` hashes. The same framing
 * `parseLengthPrefixedParts` reads back.
 */
//@ verify
//@ contract Frames the parts so that no two distinct part lists produce the same string: reading the result back with parseLengthPrefixedParts returns exactly the parts it was given.
//@ ensures parseLengthPrefixedParts(\result) === parts
export function frameLengthPrefixedParts(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join("|");
}

/**
 * Reads a framed string back into its parts: `null` when the material is not
 * a well-formed `length:part` sequence joined by `|`. Lengths are decimal,
 * read leniently (leading zeroes accepted); a part must occupy exactly the
 * characters its prefix claims.
 */
//@ verify
export function parseLengthPrefixedParts(material: string): string[] | null {
  return parseFramedFrom(material, 0);
}

/** Parses the parts of `material` from `position` on; `position` sits at a part boundary. */
//@ verify
//@ decreases material.length - position
function parseFramedFrom(material: string, position: number): string[] | null {
  //@ type position nat
  if (position >= material.length) return [];
  const digitsEnd = scanDigits(material, position);
  // A part's length prefix is at least one digit and is followed by its colon.
  if (digitsEnd === position || digitsEnd >= material.length) return null;
  if (material[digitsEnd] !== ":") return null;
  const length = parseDigits(material, position, digitsEnd);
  const partStart = digitsEnd + 1;
  if (partStart + length > material.length) return null;
  const part = material.slice(partStart, partStart + length);
  const afterPart = partStart + length;
  if (afterPart === material.length) return [part];
  // A separator is only ever between parts, so the material must continue.
  if (material[afterPart] !== "|" || afterPart + 1 >= material.length) return null;
  const rest = parseFramedFrom(material, afterPart + 1);
  if (rest === null) return null;
  return [part, ...rest];
}

/** The end of the run of ASCII digits starting at `position`. */
//@ verify
//@ inline-ensures
//@ requires position <= material.length
//@ ensures \result >= position
//@ ensures \result <= material.length
//@ decreases material.length - position
function scanDigits(material: string, position: number): number {
  //@ type position nat
  if (position >= material.length) return position;
  const code = material.charCodeAt(position);
  if (code < 48 || code > 57) return position;
  return scanDigits(material, position + 1);
}

/** The decimal value of the digit characters `material[position..end)`. */
//@ verify
//@ inline-ensures
//@ requires position <= end
//@ requires end <= material.length
//@ ensures \result >= 0
//@ decreases end - position
function parseDigits(material: string, position: number, end: number): number {
  //@ type position nat
  //@ type end nat
  if (end === position) return 0;
  const code = material.charCodeAt(end - 1);
  // parseFramedFrom only ever passes a run scanDigits found to be ASCII
  // digits; the clamp keeps the function total (its value non-negative) for
  // any input, which the slice bounds below rely on.
  const digit = code < 48 ? 0 : code > 57 ? 9 : code - 48;
  return parseDigits(material, position, end - 1) * 10 + digit;
}
