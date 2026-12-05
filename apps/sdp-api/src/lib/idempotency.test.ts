import { canonicalJson, normalizeDecimalString } from "@sdp/types/idempotency";
import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import {
  buildEarnVaultParRedemptionFingerprint,
  normalizeForFingerprint,
  resolveIdempotencyReplay,
} from "./idempotency";

/**
 * The implementation `normalizeDecimalString` replaced when it was isolated for
 * formal verification (docs/verification/normalize-decimal.md): part extraction
 * via `split(".")` destructuring. Kept here verbatim; the differential test
 * below pins the `indexOf`/`slice` shape to the same behavior on every input.
 */
function legacyNormalizeDecimalString(value: string): string {
  const [integer = "0", fraction = ""] = value.split(".");
  let start = 0;
  while (integer[start] === "0" && isAsciiDigitLegacy(integer[start + 1])) start += 1;
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") end -= 1;
  const normalizedInteger = integer.slice(start) || "0";
  const normalizedFraction = fraction.slice(0, end);
  return normalizedFraction === ""
    ? normalizedInteger
    : `${normalizedInteger}.${normalizedFraction}`;
}

function isAsciiDigitLegacy(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

describe("normalizeDecimalString", () => {
  it("agrees with the legacy split-based implementation on every short input", () => {
    // Exhaustive over all strings up to length 5 from a discriminating
    // alphabet: digits on both ends of the range, the separator, a leading-zero
    // trap, and non-decimal noise.
    const alphabet = ["0", "1", "9", ".", "a", "-"];
    let inputs = [""];
    for (let length = 1; length <= 5; length += 1) {
      const next: string[] = [];
      for (const prefix of inputs) {
        for (const character of alphabet) next.push(prefix + character);
      }
      for (const input of next) {
        expect(normalizeDecimalString(input), `input: ${JSON.stringify(input)}`).toBe(
          legacyNormalizeDecimalString(input)
        );
      }
      inputs = inputs.concat(next);
    }
  });

  it("agrees with the legacy implementation on random unicode inputs", () => {
    const separators = [".", "0", "9", "\u00e9", "\uff10", "\u0000"];
    for (let seed = 0; seed < 2000; seed += 1) {
      let state = seed * 2654435761;
      const nextRandom = (bound: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state % bound;
      };
      const length = nextRandom(9);
      let input = "";
      for (let index = 0; index < length; index += 1) {
        input += separators[nextRandom(separators.length)];
      }
      expect(normalizeDecimalString(input), `input: ${JSON.stringify(input)}`).toBe(
        legacyNormalizeDecimalString(input)
      );
    }
  });

  it("canonicalizes decimal spellings: '1.0', '01' and '1' are one amount", () => {
    expect(normalizeDecimalString("1.0")).toBe("1");
    expect(normalizeDecimalString("01")).toBe("1");
    expect(normalizeDecimalString("1")).toBe("1");
    expect(normalizeDecimalString("01.50")).toBe("1.5");
    expect(normalizeDecimalString("0.010")).toBe("0.01");
    expect(normalizeDecimalString("1600.50")).toBe("1600.5");
    expect(normalizeDecimalString("00")).toBe("0");
    expect(normalizeDecimalString("0")).toBe("0");
  });

  it("is a fixed point: one pass canonicalizes, a second changes nothing", () => {
    const alphabet = ["0", "1", "9", ".", "a", "-"];
    const inputs = [""];
    for (let length = 1; length <= 4; length += 1) {
      const next: string[] = [];
      for (const prefix of inputs) {
        for (const character of alphabet) next.push(prefix + character);
      }
      inputs.push(...next);
      for (const input of next) {
        const once = normalizeDecimalString(input);
        expect(normalizeDecimalString(once), `input: ${JSON.stringify(input)}`).toBe(once);
      }
    }
  });
});

describe("canonicalJson", () => {
  it("orders keys by UTF-16 code unit at every depth, whatever their insertion order", () => {
    expect(canonicalJson({ b: 1, B: 2, a: { é: 1, z: [2, 1] }, "10": 0, "9": 0 })).toBe(
      '{"10":0,"9":0,"B":2,"a":{"z":[2,1],"é":1},"b":1}'
    );
  });
});

describe("resolveIdempotencyReplay", () => {
  it("returns null when no row has claimed the key", async () => {
    expect(await resolveIdempotencyReplay(async () => null, "fp")).toBeNull();
  });

  it("returns the existing row when its fingerprint matches", async () => {
    const row = { id: "row_1", idempotency_fingerprint: "fp" };
    expect(await resolveIdempotencyReplay(async () => row, "fp")).toBe(row);
  });

  it("treats a stored row without a fingerprint as unclaimed", async () => {
    const row = { id: "row_1", idempotency_fingerprint: null };
    expect(await resolveIdempotencyReplay(async () => row, "fp")).toBeNull();
  });

  it("throws CONFLICT when the fingerprint differs", async () => {
    const row = { id: "row_1", idempotency_fingerprint: "other" };
    await expect(resolveIdempotencyReplay(async () => row, "fp")).rejects.toSatisfy(
      (error: unknown) => error instanceof AppError && error.code === "CONFLICT"
    );
  });
});

describe("normalizeForFingerprint", () => {
  it("orders object keys deterministically and drops undefined", () => {
    const a = normalizeForFingerprint({ b: 1, a: 2, c: undefined });
    const b = normalizeForFingerprint({ a: 2, b: 1 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("buildEarnVaultParRedemptionFingerprint", () => {
  const base = { environment: "production", provider: "hastra", positionId: "earn_position_1" };

  it("keeps a shares-sourced fingerprint byte-identical to the recorded format", () => {
    // Replays and approval executions compare against fingerprints stored
    // before a par request could be sourced from held intermediate.
    expect(buildEarnVaultParRedemptionFingerprint({ ...base, shares: "1600.50" })).toBe(
      '{"environment":"production","positionId":"earn_position_1","provider":"hastra",' +
        '"scope":"earn_vault_par_redemption_request","shares":"1600.5","transactionId":null}'
    );
  });

  it("never lets an intermediate-sourced request replay a shares-sourced one", () => {
    const intermediate = buildEarnVaultParRedemptionFingerprint({
      ...base,
      intermediateAmount: "1600.5",
    });
    expect(intermediate).toContain('"intermediateAmount":"1600.5"');
    expect(intermediate).not.toContain('"shares"');
    expect(intermediate).not.toBe(
      buildEarnVaultParRedemptionFingerprint({ ...base, shares: "1600.5" })
    );
  });
});
