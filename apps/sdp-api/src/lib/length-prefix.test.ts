import { describe, expect, it } from "vitest";
import { decodeLengthPrefixed, encodeLengthPrefixed } from "./length-prefix";

describe("encodeLengthPrefixed", () => {
  it("keeps producing the material the previous inline formulation produced", () => {
    // deriveProviderRequestId hashed the old expression; the encoder must be
    // byte-identical or every stored idempotency record key would move.
    const parts = ["idempotency_record", "org_123", "", "cred_xyz", "key/with:separators"];
    expect(encodeLengthPrefixed(parts)).toBe(
      parts.map((part) => `${part.length}:${part}`).join("|")
    );
  });

  it("separates the parts a bare join would conflate", () => {
    // The collision the length prefixes exist to prevent: a separator inside a
    // part must never read as a field boundary.
    const left = ["a|b", "c"];
    const right = ["a", "b|c"];
    expect(left.join("|")).toBe(right.join("|"));
    expect(encodeLengthPrefixed(left)).not.toBe(encodeLengthPrefixed(right));
    expect(decodeLengthPrefixed(encodeLengthPrefixed(left))).toEqual(left);
    expect(decodeLengthPrefixed(encodeLengthPrefixed(right))).toEqual(right);
  });
});

describe("encodeLengthPrefixed/decodeLengthPrefixed round trip", () => {
  const cases: string[][] = [
    [],
    [""],
    ["", ""],
    ["", "", ""],
    ["|"],
    [":"],
    ["|", ":", ""],
    ["0", "1", "12", "123"],
    ["3:ab"],
    ["1:|"],
    ["5|x"],
    ["a|b", "c"],
    ["a", "b|c"],
    ["12", "34|56:78"],
    ["0:0:0"],
    ["length-prefix encoding", "scopes", "keys", "and", "separators | and : inside"],
    ["🙋‍♀️", "👨‍👩‍👧‍👦", "é"],
    ["key".repeat(100)],
    ["transfer_batch_run", "org_1", "proj_1", "wallet_1", "batch_42"],
  ];

  it.each(cases.map((parts) => [parts] as const))(
    "decodes back to the parts it encoded: %j",
    (parts) => {
      expect(decodeLengthPrefixed(encodeLengthPrefixed(parts))).toEqual(parts);
    }
  );

  it("encodes every pair of the cases differently", () => {
    const materials = cases.map((parts) => encodeLengthPrefixed(parts));
    expect(new Set(materials).size).toBe(cases.length);
  });
});
