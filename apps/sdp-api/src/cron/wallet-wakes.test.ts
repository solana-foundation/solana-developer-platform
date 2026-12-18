import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startWalletWakes, type WalletWakeJob } from "./wallet-wakes";

function setup(delaysMs: readonly number[], work: WalletWakeJob["work"] = async () => {}) {
  const runs: string[] = [];
  const tracked: Promise<void>[] = [];
  const failed = vi.fn();
  const wakes = startWalletWakes({
    environments: ["sandbox", "production"],
    jobs: [
      {
        name: "hot",
        delaysMs,
        work: async (environment, walletId) => {
          // Rounded: Node runs a 0 ms timer after 1 ms.
          runs.push(`${environment} ${walletId} @${Math.round(Date.now() / 100) * 100}`);
          await work(environment, walletId);
        },
      },
    ],
    track: (run) => tracked.push(run),
    failed,
  });
  return { wakes, runs, tracked, failed };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("startWalletWakes", () => {
  it("runs a changed wallet's job on its schedule, in that wallet's environment only", async () => {
    const { wakes, runs, tracked } = setup([0, 2_000, 13_000]);
    wakes.walletChanged("production", "wal_1");
    await vi.advanceTimersByTimeAsync(20_000);

    expect(runs).toEqual([
      "production wal_1 @0",
      "production wal_1 @2000",
      "production wal_1 @13000",
    ]);
    expect(tracked).toHaveLength(3);
  });

  it("restarts a wallet's schedule on a newer change instead of adding to it", async () => {
    const { wakes, runs } = setup([0, 13_000]);
    wakes.walletChanged("sandbox", "wal_1");
    await vi.advanceTimersByTimeAsync(5_000);
    wakes.walletChanged("sandbox", "wal_1");
    await vi.advanceTimersByTimeAsync(30_000);

    // The first change's 13 s run is dropped; the second change's runs land at 5 s and 18 s.
    expect(runs).toEqual(["sandbox wal_1 @0", "sandbox wal_1 @5000", "sandbox wal_1 @18000"]);
  });

  it("folds wallets that change during a run into its next run, at most one start per interval", async () => {
    let release: () => void = () => {};
    const { wakes, runs } = setup([0], (_environment, walletId) =>
      walletId === "wal_slow"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve()
    );
    wakes.walletChanged("sandbox", "wal_slow");
    // A 0 ms timer fires after 1 ms: the slow run is now in flight.
    await vi.advanceTimersByTimeAsync(2);
    wakes.walletChanged("sandbox", "wal_a");
    wakes.walletChanged("sandbox", "wal_b");
    await vi.advanceTimersByTimeAsync(500);
    release();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(runs).toEqual(["sandbox wal_slow @0", "sandbox wal_a @2000", "sandbox wal_b @2000"]);
  });

  it("moves on to the next wallet when one wallet's work fails, and keeps waking", async () => {
    const { wakes, runs, failed } = setup([0], async (_environment, walletId) => {
      if (walletId === "wal_bad") throw new Error("rpc down");
    });
    wakes.walletChanged("sandbox", "wal_bad");
    wakes.walletChanged("sandbox", "wal_ok");
    await vi.advanceTimersByTimeAsync(2);
    wakes.walletChanged("sandbox", "wal_later");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.any(Error), "sandbox", "hot");
    expect(runs).toEqual(["sandbox wal_bad @0", "sandbox wal_ok @0", "sandbox wal_later @2000"]);
  });

  it("drops scheduled runs on stop and ignores later changes", async () => {
    const { wakes, runs } = setup([0, 13_000]);
    wakes.walletChanged("sandbox", "wal_1");
    await vi.advanceTimersByTimeAsync(1_000);
    wakes.stop();
    wakes.walletChanged("sandbox", "wal_2");
    await vi.advanceTimersByTimeAsync(60_000);

    expect(runs).toEqual(["sandbox wal_1 @0"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("processes a continuously changing wallet during a two-minute watch", async () => {
  const { wakes, runs } = setup([14_000, 30_000]);
  for (let i = 0; i < 12; i++) {
    wakes.walletChanged("sandbox", "wal_1");
    await vi.advanceTimersByTimeAsync(10_000);
  }
  wakes.stop();
  expect(runs.length).toBeGreaterThan(0);
});
