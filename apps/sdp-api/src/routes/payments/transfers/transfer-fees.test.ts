import { describe, expect, it } from "vitest";
import { epochOfSlot, transferFeeAt } from "./transfer-fees";

describe("transfer fees", () => {
  const schedule = { slotsPerEpoch: 8192n, firstNormalEpoch: 8n, firstNormalSlot: 8160n };

  it("counts warmup epochs, which double from 32 slots, then normal ones", () => {
    expect(epochOfSlot(0n, schedule)).toBe(0n);
    expect(epochOfSlot(31n, schedule)).toBe(0n);
    expect(epochOfSlot(32n, schedule)).toBe(1n);
    expect(epochOfSlot(95n, schedule)).toBe(1n);
    expect(epochOfSlot(96n, schedule)).toBe(2n);
    expect(epochOfSlot(8160n, schedule)).toBe(8n);
    expect(epochOfSlot(8160n + 8192n, schedule)).toBe(9n);
  });

  it("rounds a fee up and caps it, under the terms in force in the epoch", () => {
    const terms = {
      olderTransferFee: { epoch: 0n, maximumFee: 1_000n, transferFeeBasisPoints: 50n },
      newerTransferFee: { epoch: 10n, maximumFee: 500n, transferFeeBasisPoints: 100n },
    };
    expect(transferFeeAt(terms, 9n)(1_001n)).toBe(6n);
    expect(transferFeeAt(terms, 10n)(1_001n)).toBe(11n);
    expect(transferFeeAt(terms, 10n)(1_000_000n)).toBe(500n);
    expect(transferFeeAt(terms, 10n)(0n)).toBe(0n);
  });

  // The mint keeps only its two latest schedules: an older transfer's fee is unknown, never guessed.
  it("knows no fee for an epoch before the oldest saved schedule", () => {
    const terms = {
      olderTransferFee: { epoch: 5n, maximumFee: 1_000n, transferFeeBasisPoints: 50n },
      newerTransferFee: { epoch: 10n, maximumFee: 500n, transferFeeBasisPoints: 100n },
    };
    expect(transferFeeAt(terms, 4n)(1_001n)).toBeNull();
    expect(transferFeeAt(terms, 5n)(1_001n)).toBe(6n);
  });
});
