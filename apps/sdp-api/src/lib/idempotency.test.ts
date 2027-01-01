import { canonicalJson } from "@sdp/types/idempotency";
import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import {
  buildEarnVaultParRedemptionFingerprint,
  deriveProviderRequestId,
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

describe("deriveProviderRequestId", () => {
  it("keeps deriving the ids stored before the encoding moved into length-prefix.ts", () => {
    // Stored record keys and provider request ids replay against these values;
    // the derivation is frozen, not free to re-format.
    expect(
      deriveProviderRequestId(["idempotency_record", "org_123", "proj_abc", "cred_xyz"], "key-1")
    ).toBe("b23da591-518e-47a3-9995-d219e97ca06a");
    expect(
      deriveProviderRequestId(["transfer_batch_run", "org_1", "proj_1", "wallet_1"], "batch_42")
    ).toBe("48d1e110-2da7-4dba-97cb-4871b182dde4");
  });

  it("never derives the same id for scopes a bare join would conflate", () => {
    expect(deriveProviderRequestId(["a|b"], "c")).not.toBe(deriveProviderRequestId(["a"], "b|c"));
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
