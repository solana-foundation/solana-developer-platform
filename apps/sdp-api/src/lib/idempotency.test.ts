import { canonicalJson } from "@sdp/types/idempotency";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import {
  buildEarnVaultParRedemptionFingerprint,
  isAbandonedReservation,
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

describe("isAbandonedReservation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses UTC for a legacy update timestamp at the abandonment cutoff", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const clock = vi.spyOn(Date, "now");
    const row = { status: "pending", updated_at: "2026-01-02 03:04:05" };

    clock.mockReturnValue(Date.parse("2026-01-02T03:14:04.999Z"));
    expect(isAbandonedReservation(row)).toBe(false);

    clock.mockReturnValue(Date.parse("2026-01-02T03:14:05.000Z"));
    expect(isAbandonedReservation(row)).toBe(true);
  });

  it("keeps a reservation pending when its update timestamp is unreadable", () => {
    expect(isAbandonedReservation({ status: "pending", updated_at: "invalid" })).toBe(false);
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
