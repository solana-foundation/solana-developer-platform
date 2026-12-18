import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enabledPaymentTransactionKinds,
  enabledTransactionModules,
  type TransactionModuleFlags,
} from "./transaction-modules";

const ALL_ON: TransactionModuleFlags = {
  dvp: true,
  earn: true,
  issuance: true,
  markets: true,
  payments: true,
};

describe("enabledTransactionModules", () => {
  it("lists every module when every area is on", () => {
    expect(enabledTransactionModules(ALL_ON)).toEqual(["payments", "earn", "dvp", "issuance"]);
  });

  it("lists only Payments when every other area is off", () => {
    expect(
      enabledTransactionModules({
        ...ALL_ON,
        dvp: false,
        earn: false,
        issuance: false,
        markets: false,
      })
    ).toEqual(["payments"]);
  });

  it("hides Earn and DvP without Markets, as the sidebar does", () => {
    expect(enabledTransactionModules({ ...ALL_ON, markets: false })).toEqual([
      "payments",
      "issuance",
    ]);
  });
});

describe("enabledTransactionModules on stable", () => {
  afterEach(() => vi.unstubAllEnvs());

  // The Earn flag is on only for an organization allowlisted for its preview (ADR 0005), and
  // the ledger lists that organization's Earn rows.
  it("shows a private preview module whose flag is on", () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    expect(enabledTransactionModules(ALL_ON)).toContain("earn");
    expect(enabledTransactionModules({ ...ALL_ON, earn: false })).not.toContain("earn");
  });
});

describe("enabledPaymentTransactionKinds", () => {
  it("offers ramps only where the channel runs Ramps, and confidential pay nowhere", () => {
    expect(enabledPaymentTransactionKinds({ ramps: false })).toEqual([
      "pay",
      "batch_pay",
      "recurring_pay",
      "deposit",
      "request_deposit",
      "external_send",
      "internal_transfer",
    ]);
    expect(enabledPaymentTransactionKinds({ ramps: true })).toEqual([
      "pay",
      "batch_pay",
      "recurring_pay",
      "deposit",
      "request_deposit",
      "external_send",
      "internal_transfer",
      "onramp",
      "offramp",
    ]);
  });
});
