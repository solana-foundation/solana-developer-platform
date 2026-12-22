import { canonicalJson, normalizeDecimalString } from "@sdp/types/idempotency";
import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import {
  buildEarnVaultParRedemptionFingerprint,
  normalizeForFingerprint,
  resolveIdempotencyReplay,
} from "./idempotency";

describe("canonicalJson", () => {
  it("orders keys by UTF-16 code unit at every depth, whatever their insertion order", () => {
    expect(canonicalJson({ b: 1, B: 2, a: { é: 1, z: [2, 1] }, "10": 0, "9": 0 })).toBe(
      '{"10":0,"9":0,"B":2,"a":{"z":[2,1],"é":1},"b":1}'
    );
  });
});

describe("normalizeDecimalString", () => {
  // The canonical-form fixed point — applying the function to its own output is
  // the identity for every string — is formally verified with LemmaScript
  // (packages/sdp-types/proof). These tests pin which spelling each class of
  // inputs collapses to, which the fixed-point theorem alone does not.
  it("spells one amount for spellings that differ only in zeroes", () => {
    expect(normalizeDecimalString("1.0")).toBe("1");
    expect(normalizeDecimalString("01")).toBe("1");
    expect(normalizeDecimalString("001.000")).toBe("1");
    expect(normalizeDecimalString("1")).toBe("1");
  });

  it("keeps a zero's own spelling and keeps one fractional digit past the zeroes", () => {
    expect(normalizeDecimalString("0")).toBe("0");
    expect(normalizeDecimalString("0.0")).toBe("0");
    expect(normalizeDecimalString("0.10")).toBe("0.1");
    expect(normalizeDecimalString("0000.5000")).toBe("0.5");
  });

  it("keeps a leading zero when no digit follows it, and non-digits keep theirs", () => {
    expect(normalizeDecimalString("0")).toBe("0");
    expect(normalizeDecimalString("0x")).toBe("0x");
    // The scan compares characters, so a non-decimal integer stops the strip:
    // "00a1" loses its first zero (a digit followed it) and then stops at "a".
    expect(normalizeDecimalString("00a1")).toBe("0a1");
  });

  it("drops a bare point and treats a missing part as empty", () => {
    expect(normalizeDecimalString(".")).toBe("0");
    expect(normalizeDecimalString(".5")).toBe("0.5");
    expect(normalizeDecimalString("5.")).toBe("5");
    expect(normalizeDecimalString("")).toBe("0");
  });

  it("takes the first two dot-separated parts like String.prototype.split", () => {
    expect(normalizeDecimalString("1.2.3")).toBe("1.2");
    expect(normalizeDecimalString("1.2.3.4")).toBe("1.2");
  });

  it("is idempotent, so a canonical spelling is a fixed point", () => {
    for (const value of ["1.0", "01", "1", "0.100", "0000.5000", "0x", "", ".", "1.2.3"]) {
      expect(normalizeDecimalString(normalizeDecimalString(value))).toBe(
        normalizeDecimalString(value)
      );
    }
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
