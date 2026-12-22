import { describe, expect, it } from "vitest";
import {
  activityKind,
  formatDecimalAmount,
  formatElapsedShort,
  formatExactDecimalAmount,
  formatSignedAmount,
  rampFiatSide,
  summarizeBatch,
} from "./payments-presentation";

describe("activityKind", () => {
  it("prefers the ledger kind over type and direction", () => {
    expect(activityKind({ kind: "pay", type: "transfer", direction: "inbound" })).toBe("pay");
    expect(activityKind({ kind: "request_deposit", type: "transfer" })).toBe("deposit");
    expect(activityKind({ kind: "batch_pay", type: "transfer" })).toBe("batch");
  });

  it("falls back to type and direction", () => {
    expect(activityKind({ type: "onramp" })).toBe("deposit");
    expect(activityKind({ type: "transfer", direction: "inbound" })).toBe("deposit");
    expect(activityKind({ type: "transfer", direction: "outbound" })).toBe("transfer");
    expect(activityKind({ type: "transfer_batch" })).toBe("batch");
  });
});

describe("formatSignedAmount", () => {
  it("signs by direction with a typographic minus, cut to two places", () => {
    expect(formatSignedAmount("2400", "outbound", "USDC", "token", "en-US")).toBe("−2,400.00 USDC");
    expect(formatSignedAmount("-18.4", "inbound", "SOL", "token", "en-US")).toBe("+18.40 SOL");
    expect(formatSignedAmount("12.349999", "inbound", "USDC", "token", "en-US")).toBe(
      "+12.34 USDC"
    );
    expect(formatSignedAmount("0.000125", undefined, undefined, "token", "en-US")).toBe("<0.01");
  });

  it("keeps every digit of a fiat amount", () => {
    expect(formatSignedAmount("12.349", "inbound", "KWD", "fiat", "en-US")).toBe("+12.349 KWD");
    expect(formatSignedAmount("1200", "inbound", "USD", "fiat", "en-US")).toBe("+1,200.00 USD");
  });

  it("returns null without an amount", () => {
    expect(formatSignedAmount(undefined, "outbound", "USDC", "token")).toBeNull();
  });
});

describe("formatElapsedShort", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");

  it("uses one narrow unit", () => {
    expect(formatElapsedShort("2026-09-24T11:58:00Z", "en-US", "UTC", now)).toBe("2m");
    expect(formatElapsedShort("2026-09-24T09:00:00Z", "en-US", "UTC", now)).toBe("3h");
    expect(formatElapsedShort("2026-09-19T12:00:00Z", "en-US", "UTC", now)).toBe("5d");
    expect(formatElapsedShort("2026-09-24T11:59:50Z", "en-US", "UTC", now)).toBe("1m");
  });

  it("switches to a date after a week or for future times", () => {
    expect(formatElapsedShort("2026-09-10T12:00:00Z", "en-US", "UTC", now)).toBe("Sep 10");
    expect(formatElapsedShort("2026-09-25T12:00:00Z", "en-US", "UTC", now)).toBe("Sep 25");
  });

  it("dates the day it was in the viewer's zone", () => {
    expect(formatElapsedShort("2026-09-11T02:00:00Z", "en-US", "America/Chicago", now)).toBe(
      "Sep 10"
    );
  });

  it("returns null for a missing or invalid timestamp", () => {
    expect(formatElapsedShort(undefined, "en-US", "UTC")).toBeNull();
    expect(formatElapsedShort("not a date", "en-US", "UTC")).toBeNull();
  });
});

describe("summarizeBatch", () => {
  const recipient = (status: "pending" | "confirmed" | "failed") => ({ status });

  it("counts recipients when it has them", () => {
    expect(
      summarizeBatch({ status: "partially_failed", recipientCount: 8 }, [
        recipient("failed"),
        ...Array.from({ length: 7 }, () => recipient("confirmed")),
      ])
    ).toEqual({
      key: "DashboardPayments.batchSummary.someFailed",
      values: { failed: 1, count: 8 },
      tone: "attention",
    });
    expect(
      summarizeBatch({ status: "processing", recipientCount: 3 }, [
        recipient("confirmed"),
        recipient("pending"),
        recipient("pending"),
      ])
    ).toEqual({
      key: "DashboardPayments.batchSummary.confirmedOf",
      values: { confirmed: 1, count: 3 },
      tone: "progress",
    });
    expect(
      summarizeBatch({ status: "confirmed", recipientCount: 2 }, [
        recipient("confirmed"),
        recipient("confirmed"),
      ])
    ).toEqual({
      key: "DashboardPayments.batchSummary.allSettled",
      values: { count: 2 },
      tone: "positive",
    });
    expect(summarizeBatch({ status: "failed", recipientCount: 1 }, [recipient("failed")])).toEqual({
      key: "DashboardPayments.batchSummary.allFailed",
      values: { count: 1 },
      tone: "critical",
    });
  });

  it("reads the batch status without recipients", () => {
    expect(summarizeBatch({ status: "partially_failed", recipientCount: 8 })).toEqual({
      key: "DashboardPayments.batchSummary.partiallyFailed",
      values: { count: 8 },
      tone: "attention",
    });
    expect(summarizeBatch({ status: "archived", recipientCount: 4 })).toEqual({
      key: "DashboardPayments.batchSummary.archived",
      values: { count: 4 },
      tone: "neutral",
    });
  });
});

describe("rampFiatSide", () => {
  const sale = {
    id: "xfr_sale",
    custodyWalletId: "cwlt_1",
    providerWalletId: "wallet_1",
    status: "completed",
    signature: null,
    rampsMemo: {},
    type: "offramp",
    fiatAmount: "20.69",
    fiatCurrency: "USD",
  } as const;

  it("reads a paid sale as the payout the provider reported, not its quote", () => {
    expect(rampFiatSide({ ...sale, fiatPayout: { amount: "20.82", currency: "USD" } })).toEqual({
      amount: "20.82",
      currency: "USD",
    });
  });

  it("falls back to the quote until the provider reports a payout, and to nothing", () => {
    expect(rampFiatSide(sale)).toEqual({ amount: "20.69", currency: "USD" });
    expect(rampFiatSide({ ...sale, fiatAmount: undefined })).toBeNull();
  });
});

describe("formatDecimalAmount", () => {
  it("cuts the amount to two places and writes dust as <0.01", () => {
    expect(formatDecimalAmount("0.0000001", "en")).toBe("<0.01");
    expect(formatDecimalAmount("0.000000000001", "en")).toBe("<0.01");
    expect(formatDecimalAmount("6.999", "en")).toBe("6.99");
    expect(formatDecimalAmount("123456789.123456789", "en")).toBe("123,456,789.12");
  });

  it("pads to two decimals and passes text that is not a number through", () => {
    expect(formatDecimalAmount("12000", "en")).toBe("12,000.00");
    expect(formatDecimalAmount("12.5", "en")).toBe("12.50");
    expect(formatDecimalAmount("abc", "en")).toBe("abc");
  });

  it("formats an amount typed with a bare leading or trailing point", () => {
    expect(formatDecimalAmount(".000001", "en")).toBe("<0.01");
    expect(formatDecimalAmount("-.5", "en")).toBe("-0.50");
    expect(formatDecimalAmount("1000000.", "en")).toBe("1,000,000.00");
    expect(formatDecimalAmount(".", "en")).toBe(".");
  });
});

describe("formatExactDecimalAmount", () => {
  it("keeps every digit of a network fee, with at least two places", () => {
    expect(formatExactDecimalAmount("0.000005", "en")).toBe("0.000005");
    expect(formatExactDecimalAmount("123456789.123456789", "en")).toBe("123,456,789.123456789");
    expect(formatExactDecimalAmount("12.5", "en")).toBe("12.50");
  });
});
