// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCH_REFRESH_MS } from "@/lib/dashboard-read-cadence";
import { DashboardSWRCache } from "@/test/swr";
import { PAYMENT_TRANSFER } from "@/test/transactions";
import { setVisibility } from "@/test/visibility";
import * as transferData from "./transaction-detail.data";
import { usePaymentTransfer } from "./use-payment-transfer";

/** Opens a payment's page whose transfer reads answer with `transfer`, once its first read lands. */
async function watch(transfer: transferData.PaymentTransferDetail) {
  const read = vi
    .spyOn(transferData, "fetchPaymentTransferFromDashboard")
    .mockResolvedValue(transfer);
  renderHook(() => usePaymentTransfer(transfer.id), { wrapper: DashboardSWRCache });
  await elapse(0);
  return read;
}

async function elapse(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("usePaymentTransfer", () => {
  it("reads a pending payment's transfer at the watch cadence until a read says it settled", async () => {
    const read = await watch({ ...PAYMENT_TRANSFER, status: "processing" });
    expect(read).toHaveBeenCalledTimes(1);
    await elapse(WATCH_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(2);
    await elapse(WATCH_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(3);

    read.mockResolvedValue({ ...PAYMENT_TRANSFER, status: "confirmed" });
    await elapse(WATCH_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(4);
    await elapse(WATCH_REFRESH_MS * 3);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("leaves a pending ramp to the ramp's own poll", async () => {
    const read = await watch({ ...PAYMENT_TRANSFER, type: "offramp", status: "awaiting_payment" });
    await elapse(WATCH_REFRESH_MS * 2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not read a pending payment again while its tab is hidden", async () => {
    const read = await watch({ ...PAYMENT_TRANSFER, status: "processing" });
    setVisibility("hidden");
    await elapse(WATCH_REFRESH_MS * 2);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
