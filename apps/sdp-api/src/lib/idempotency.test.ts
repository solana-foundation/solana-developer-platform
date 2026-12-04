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

describe("normalizeDecimalString", () => {
  // Canonicity, idempotence and uniqueness are formally verified with
  // LemmaScript (docs/verification/idempotency-decimal.md). These tests pin
  // the behavior the verifier's model mirrors, not the proof itself.
  it("strips leading integer zeroes and trailing fraction zeroes", () => {
    expect(normalizeDecimalString("01.500")).toBe("1.5");
    expect(normalizeDecimalString("0001")).toBe("1");
    expect(normalizeDecimalString("1.0")).toBe("1");
    expect(normalizeDecimalString("0.500")).toBe("0.5");
  });

  it("keeps one zero for a zero amount and never returns a bare point", () => {
    expect(normalizeDecimalString("0")).toBe("0");
    expect(normalizeDecimalString("00.00")).toBe("0");
    expect(normalizeDecimalString("0.000")).toBe("0");
  });

  it("keeps fraction zeroes that carry value", () => {
    expect(normalizeDecimalString("1.05")).toBe("1.05");
    expect(normalizeDecimalString("0.005")).toBe("0.005");
    expect(normalizeDecimalString("10")).toBe("10");
  });

  it("re-normalizes its own output to itself", () => {
    for (const spelling of ["1.5", "01.500", "0", "00.00", "12.345", "0.005", "100.0100"]) {
      expect(normalizeDecimalString(normalizeDecimalString(spelling))).toBe(
        normalizeDecimalString(spelling)
      );
    }
  });

  it("gives one spelling per amount", () => {
    const spellings = ["1.5", "01.50", "001.5", "1.500", "1.5"];
    expect(new Set(spellings.map(normalizeDecimalString)).size).toBe(1);
  });

  it("never gives one spelling to two amounts", () => {
    expect(normalizeDecimalString("1.5")).not.toBe(normalizeDecimalString("1.05"));
    expect(normalizeDecimalString("10")).not.toBe(normalizeDecimalString("1.0"));
    expect(normalizeDecimalString("0.5")).not.toBe(normalizeDecimalString("0.05"));
  });

  it("agrees with a split-based reference on every short string", () => {
    // The production function reads fields with indexOf and slices; the
    // reference uses split. Exhaustively checked to length 6 over
    // {0, 1, 9, ., x} (and differentially fuzzed beyond that); this pins a
    // prefix of that sweep so a refactor cannot silently switch mechanics.
    const reference = (v: string): string => {
      const [int, frac = ""] = v.split(".");
      // A leading zero goes only while a digit follows it, so "0" and "0x"
      // keep theirs — the same lookahead the production scans use. An empty
      // integer field (".5") falls back to "0", as the scans do.
      const normInt = int.replace(/^0+(?=[0-9])/, "") || "0";
      const normFrac = frac.replace(/0+$/, "");
      return normFrac === "" ? normInt : `${normInt}.${normFrac}`;
    };
    const alphabet = ["0", "1", "9", ".", "x"];
    let checked = 0;
    for (const a of alphabet)
      for (const b of alphabet)
        for (const c of alphabet)
          for (const d of alphabet)
            for (const e of alphabet) {
              const s = `${a}${b}${c}${d}${e}`;
              expect(normalizeDecimalString(s)).toBe(reference(s));
              checked += 1;
            }
    expect(checked).toBe(5 ** 5);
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
