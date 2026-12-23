import {
  EARN_PROVIDER_REPORT_STATUSES,
  providerReportStatusFromData,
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

describe("persisted provider report status", () => {
  const changedAt = "2026-12-22T00:00:00.000Z";
  it("starts every order as expected, then reads the recorded status", () => {
    expect(providerReportStatusFromData({})).toBe("expected");
    for (const status of EARN_PROVIDER_REPORT_STATUSES)
      expect(providerReportStatusFromData({ providerReport: { status, changedAt } })).toBe(status);
  });
  it.each([
    null,
    {},
    { changedAt },
    { status: "unreported" },
    { status: "future_status", changedAt },
    { status: "unreported", changedAt: "bad" },
    { status: "unreported", changedAt, by: "x" },
  ])("rejects malformed present report %j", (providerReport) => {
    expect(() => providerReportStatusFromData({ providerReport })).toThrow();
  });
});
