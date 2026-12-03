import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enabledPaymentTransactionKinds,
  enabledTransactionModules,
  type TransactionModuleFlags,
} from "./transaction-modules";

const ALL_ON: TransactionModuleFlags = {
  dvp: true,
  earn: true,
  heliusRings: true,
  issuance: true,
  markets: true,
  payments: true,
  privateChannels: true,
};

describe("enabledTransactionModules", () => {
  it("lists every module when every area is on", () => {
    expect(enabledTransactionModules(ALL_ON)).toEqual([
      "payments",
      "earn",
      "dvp",
      "private_channels",
      "issuance",
      "rings",
    ]);
  });

  it("lists only Payments when every other area is off", () => {
    expect(
      enabledTransactionModules({
        ...ALL_ON,
        dvp: false,
        earn: false,
        heliusRings: false,
        issuance: false,
        markets: false,
        privateChannels: false,
      })
    ).toEqual(["payments"]);
  });

  it("hides Earn and DvP without Markets, as the sidebar does", () => {
    expect(enabledTransactionModules({ ...ALL_ON, markets: false })).toEqual([
      "payments",
      "private_channels",
      "issuance",
      "rings",
    ]);
  });
});

describe("enabledTransactionModules on stable", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("leaves out a private preview module even when its flag is on (ADR 0005)", () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    expect(enabledTransactionModules(ALL_ON)).not.toContain("earn");
    expect(enabledTransactionModules(ALL_ON)).toContain("payments");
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
    ]);
    expect(enabledPaymentTransactionKinds({ ramps: true })).toEqual([
      "pay",
      "batch_pay",
      "recurring_pay",
      "deposit",
      "request_deposit",
      "onramp",
      "offramp",
    ]);
  });
});
