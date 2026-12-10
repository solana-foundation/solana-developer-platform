import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalescedWake } from "./coalesced-wake";

describe("coalescedWake", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("folds a burst into one run, and wakes during a run into one more after the interval", async () => {
    let release: () => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const { wake } = coalescedWake(2_000, run, () => {});

    for (let i = 0; i < 10; i += 1) wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    // Wakes while the run is in flight fold into a single follow-up.
    for (let i = 0; i < 10; i += 1) wake();
    release();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps waking after a failed run, and stop drops a pending wake", async () => {
    const failed = vi.fn();
    const run = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined);
    const { wake, stop } = coalescedWake(1_000, run, failed);

    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledTimes(1);
    wake();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);

    wake();
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
