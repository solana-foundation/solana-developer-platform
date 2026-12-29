import { isCanonicalDecimalSpelling, normalizeDecimalString } from "@sdp/types/idempotency";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyParameters } from "@/test/helpers/property";

/**
 * Property tests for `normalizeDecimalString` (`@sdp/types/idempotency`), the
 * decimal spelling behind the Idempotency-Key fingerprints and the dashboard's
 * browser keys. Its idempotence, canonical output and fixed points are
 * machine-checked proofs (see `packages/sdp-types/VERIFICATION.md`); these
 * tests pin the same properties at runtime and cover what the proof does not:
 * value preservation against an independent bigint model, for well-formed
 * decimal spellings. Expected values never come from the code under test or a
 * float.
 */

/** A run of decimal digits, possibly empty. */
const digitRunArb = (minLength: number) =>
  fc
    .array(fc.constantFrom(..."0123456789"), { minLength, maxLength: 9 })
    .map((digits) => digits.join(""));

/**
 * Every well-formed decimal spelling: digits with at most one dot, anywhere —
 * ".5", "1.", "007.050", "000" — the inputs an amount-equality claim means.
 */
const wellFormedSpellingArb = fc
  .record({ left: digitRunArb(0), dot: fc.boolean(), right: digitRunArb(0) })
  .map(({ left, dot, right }) => (dot ? `${left}.${right}` : left))
  .filter((spelling) => spelling.length > 0);

/** A canonical decimal spelling: no strippable zeroes, no bare point. */
const canonicalSpellingArb = fc
  .record({
    head: digitRunArb(1).filter((head) => head === "0" || !head.startsWith("0")),
    tail: digitRunArb(0).filter((tail) => !tail.endsWith("0")),
  })
  .map(({ head, tail }) => (tail === "" ? head : `${head}.${tail}`));

/**
 * An exact model of the amount a well-formed spelling names: `numerator /
 * 10n ** scale`, computed with bigint arithmetic — never a float, and never
 * through `normalizeDecimalString`.
 */
function parseAmount(spelling: string): { numerator: bigint; scale: number } {
  const point = spelling.indexOf(".");
  if (point === -1) {
    return { numerator: BigInt(spelling), scale: 0 };
  }
  const integer = spelling.slice(0, point) || "0";
  const fraction = spelling.slice(point + 1);
  return { numerator: BigInt(integer + fraction), scale: fraction.length };
}

/** Whether two spellings name the same amount: cross-multiplied bigint scales. */
function sameAmount(a: string, b: string): boolean {
  const x = parseAmount(a);
  const y = parseAmount(b);
  return x.numerator * 10n ** BigInt(y.scale) === y.numerator * 10n ** BigInt(x.scale);
}

/** The canonical spelling of a well-formed spelling's amount, by the model's rules. */
function modelCanonical(spelling: string): string {
  const point = spelling.indexOf(".");
  const integer = point === -1 ? spelling : spelling.slice(0, point) || "0";
  const fraction = point === -1 ? "" : spelling.slice(point + 1);
  const head = BigInt(integer).toString();
  const tail = fraction.replace(/0+$/, "");
  return tail === "" ? head : `${head}.${tail}`;
}

describe("normalizeDecimalString", () => {
  it("is idempotent: re-normalizing changes nothing, whatever the string holds", () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        expect(normalizeDecimalString(normalizeDecimalString(value))).toBe(
          normalizeDecimalString(value)
        );
      }),
      propertyParameters()
    );
  });

  it("always returns a canonical spelling, whatever the string holds", () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        expect(isCanonicalDecimalSpelling(normalizeDecimalString(value))).toBe(true);
      }),
      propertyParameters()
    );
  });

  it("returns canonical spellings unchanged", () => {
    fc.assert(
      fc.property(canonicalSpellingArb, (spelling) => {
        expect(isCanonicalDecimalSpelling(spelling)).toBe(true);
        expect(normalizeDecimalString(spelling)).toBe(spelling);
      }),
      propertyParameters()
    );
  });

  it("preserves the amount of every well-formed spelling", () => {
    fc.assert(
      fc.property(wellFormedSpellingArb, (spelling) => {
        expect(sameAmount(spelling, normalizeDecimalString(spelling))).toBe(true);
      }),
      propertyParameters()
    );
  });

  it("returns the one canonical spelling of the amount: the model's", () => {
    fc.assert(
      fc.property(wellFormedSpellingArb, (spelling) => {
        // Canonical and the same amount pin the result exactly: only one
        // canonical spelling names a given amount.
        expect(normalizeDecimalString(spelling)).toBe(modelCanonical(spelling));
      }),
      propertyParameters()
    );
  });

  it("keeps the examples the fingerprint paths rely on", () => {
    expect(normalizeDecimalString("1.0")).toBe("1");
    expect(normalizeDecimalString("01")).toBe("1");
    expect(normalizeDecimalString("1")).toBe("1");
    expect(normalizeDecimalString("0.500")).toBe("0.5");
    expect(normalizeDecimalString("1.")).toBe("1");
    expect(normalizeDecimalString(".5")).toBe("0.5");
    expect(normalizeDecimalString("000")).toBe("0");
    expect(normalizeDecimalString("")).toBe("0");
    // A leading zero goes only while a digit follows it.
    expect(normalizeDecimalString("0")).toBe("0");
    expect(normalizeDecimalString("00x")).toBe("0x");
    // Extra dot segments drop out, as split's later elements do.
    expect(normalizeDecimalString("1.2.3")).toBe("1.2");
  });
});
