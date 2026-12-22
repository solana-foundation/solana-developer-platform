import {
  providerOrderUnreportedFromData,
  providerSettlementHoldFromData,
} from "@sdp/types/earn-provider-orders";
import { describe, expect, it } from "vitest";

describe("persisted provider settlement holds", () => {
  it("distinguishes an absent hold from a valid hold", () => {
    expect(providerSettlementHoldFromData({})).toBeNull();
    const hold = {
      reason: "identity_mismatch",
      message: "Finalized receipt conflicts",
      observedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(providerSettlementHoldFromData({ providerSettlementHold: hold })).toEqual(hold);
  });
  it.each([
    null,
    {},
    { reason: "future_reason" },
    { reason: "identity_mismatch", message: "", observedAt: "bad" },
  ])("rejects malformed present hold %j", (hold) => {
    expect(() => providerSettlementHoldFromData({ providerSettlementHold: hold })).toThrow();
  });
});

describe("persisted unreported marks", () => {
  it("distinguishes an absent mark from a valid mark", () => {
    expect(providerOrderUnreportedFromData({})).toBeNull();
    const unreported = { observedAt: "2026-12-22T00:00:00.000Z" };
    expect(providerOrderUnreportedFromData({ providerOrderUnreported: unreported })).toEqual(
      unreported
    );
  });
  it.each([null, {}, { observedAt: "bad" }, { observedAt: "2026-12-22T00:00:00.000Z", by: "x" }])(
    "rejects malformed present mark %j",
    (mark) => {
      expect(() => providerOrderUnreportedFromData({ providerOrderUnreported: mark })).toThrow();
    }
  );
});
