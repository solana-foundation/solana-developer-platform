import {
  canonicalFaithful,
  type JsonModel,
  jsonEquals,
  jsonText,
  isSortedUnique,
} from "@sdp/types/canonical-json.model";
import {
  canonicalJson,
  canonicalObjectText,
  type CanonicalJsonValue,
} from "@sdp/types/idempotency";
import { describe, expect, it } from "vitest";

/**
 * Parity between the runtime canonicalizer and its verification model. The
 * invariant itself (key-order-insensitive, deterministic canonical text) is
 * machine-checked by LemmaScript/Dafny in
 * `packages/sdp-types/src/canonical-json.model.ts`; this suite pins that model
 * to the `canonicalJson` the Idempotency-Key middleware actually runs, so the
 * mirror cannot drift silently. See `docs/testing/verified-canonical-json.md`.
 */

/** The model boundary: leaves as their exact `JSON.stringify` text. */
function toModel(value: CanonicalJsonValue): JsonModel {
  if (value === null || typeof value !== "object") {
    return { kind: "leaf", text: JSON.stringify(value) };
  }
  if (Array.isArray(value)) {
    return { kind: "array", items: value.map(toModel) };
  }
  return {
    kind: "object",
    entries: Object.keys(value)
      .sort()
      .map((key) => ({ key, value: toModel(value[key]) })),
  };
}

/** An object's members as sorted entries, the shape `canonicalObjectText` takes. */
function entriesOf(value: CanonicalJsonValue): { key: string; value: CanonicalJsonValue }[] {
  expect(value).toBeTypeOf("object");
  expect(Array.isArray(value)).toBe(false);
  return Object.keys(value as { [key: string]: CanonicalJsonValue })
    .sort()
    .map((key) => ({ key, value: (value as { [key: string]: CanonicalJsonValue })[key] }));
}

/** The same value rebuilt with every object's keys inserted in reverse order. */
function withReversedKeyOrder(value: CanonicalJsonValue): CanonicalJsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(withReversedKeyOrder);
  const copy: { [key: string]: CanonicalJsonValue } = {};
  for (const key of Object.keys(value).reverse()) {
    copy[key] = withReversedKeyOrder(value[key]);
  }
  return copy;
}

const CORPUS: CanonicalJsonValue[] = [
  null,
  true,
  false,
  0,
  -0,
  -12.5,
  1e21,
  1e-7,
  "",
  "hello",
  "é\n\"quoted\"\\",
  [],
  [1, "a", null, true],
  [[[]]],
  {},
  { "": 1 },
  { b: 1, a: 2 },
  { "10": 0, "9": 0, B: 2, b: 1, a: { é: 1, z: [2, 1] } },
  { 'a"b': 1, "c\\d": { deeper: [{}], "": [false] } },
  // The middleware fingerprints request parts shaped like this.
  {
    method: "POST",
    path: "/v1/payments",
    body: { amount: "10.00", currency: "USDC", destination: { kind: "wallet", value: "0x0" } },
  },
];

describe("canonicalJson vs the verified model", () => {
  it("spells every corpus value exactly as the model's jsonText does", () => {
    for (const value of CORPUS) {
      expect(jsonText(toModel(value))).toBe(canonicalJson(value));
    }
  });

  it("spells object members exactly as canonicalObjectText does", () => {
    for (const value of CORPUS) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      expect(canonicalObjectText(entriesOf(value))).toBe(canonicalJson(value));
    }
  });

  it("feeds the model sorted unique-key entries, the theorems' precondition", () => {
    for (const value of CORPUS) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const entries = toModel(value);
      expect(entries.kind).toBe("object");
      if (entries.kind !== "object") continue;
      expect(isSortedUnique(entries.entries)).toBe(true);
    }
  });

  it("reversing key insertion order changes no text and no structural equality", () => {
    for (const value of CORPUS) {
      const reordered = withReversedKeyOrder(value);
      expect(canonicalJson(reordered)).toBe(canonicalJson(value));
      expect(jsonEquals(toModel(value), toModel(reordered))).toBe(true);
      expect(canonicalFaithful(toModel(value), toModel(reordered))).toBe(true);
    }
  });

  it("re-sorts permuted entries to the same object text (the proven permutation case)", () => {
    for (const value of CORPUS) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const entries = entriesOf(value);
      // Any ordering of the same entries, re-sorted through the boundary
      // (Object.keys().sort()), must spell the same text — the runtime face
      // of entriesTextOrderInsensitive.
      const permuted = entries.slice().reverse();
      const rebuilt = Object.fromEntries(permuted.map((entry) => [entry.key, entry.value]));
      expect(canonicalObjectText(entriesOf(rebuilt))).toBe(canonicalObjectText(entries));
    }
  });
});
