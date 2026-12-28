import { describe, expect, it } from "vitest";
import { frameLengthPrefixedParts, parseLengthPrefixedParts } from "./idempotency-framing";

describe("frameLengthPrefixedParts", () => {
  it("frames each part as its length, a colon, the part, joined by pipes", () => {
    expect(frameLengthPrefixedParts([])).toBe("");
    expect(frameLengthPrefixedParts(["a"])).toBe("1:a");
    expect(frameLengthPrefixedParts(["ab", "c"])).toBe("2:ab|1:c");
    expect(frameLengthPrefixedParts(["", "0"])).toBe("0:|1:0");
  });

  it("separates part lists that a bare join would collapse", () => {
    // Without the length prefixes both sides would join to "a|1|x".
    expect(frameLengthPrefixedParts(["a|1", "x"])).toBe("3:a|1|1:x");
    expect(frameLengthPrefixedParts(["a", "1|x"])).toBe("1:a|3:1|x");
  });
});

describe("parseLengthPrefixedParts", () => {
  it("reads back what the framing wrote", () => {
    const scopes = [
      ["idempotency_record", "org_1", "proj_2", "cred_3"],
      [],
      [""],
      ["a|b", "c:d", "1234", ""],
      ["emoji ✓ and späce", "|:|"],
    ];
    for (const parts of scopes) {
      expect(parseLengthPrefixedParts(frameLengthPrefixedParts(parts))).toEqual(parts);
    }
  });

  it("refuses a truncated, misjoined or colonless material", () => {
    expect(parseLengthPrefixedParts("3:ab")).toBeNull(); // part shorter than its prefix claims
    expect(parseLengthPrefixedParts("2:ab3:cd")).toBeNull(); // missing separator
    expect(parseLengthPrefixedParts("ab|1:c")).toBeNull(); // no length prefix
    expect(parseLengthPrefixedParts("2:ab|")).toBeNull(); // separator with nothing after it
    expect(parseLengthPrefixedParts("x:ab")).toBeNull(); // prefix is not a number
  });

  it("reads a part longer than one segment, pipes and colons included", () => {
    expect(parseLengthPrefixedParts("3:a|b|1:x")).toEqual(["a|b", "x"]);
    expect(parseLengthPrefixedParts("1:||1::")).toEqual(["|", ":"]);
  });
});
