import { MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { describe, expect, it } from "vitest";
import { calculateTransferFee, quoteTransferFeeFor, transferFeeForEpoch } from "./transfer-fee";
import type { TransferFee } from "./transfer-fee-schedule";

function fee(transferFeeBasisPoints: number, maximumFee: bigint, epoch = 0n): TransferFee {
  return { epoch, maximumFee, transferFeeBasisPoints };
}

describe("calculateTransferFee", () => {
  it.each([
    { bps: 0, max: 1_000n, amount: 1_000_000n, expected: 0n },
    { bps: 100, max: 1_000_000n, amount: 1_515_152n, expected: 15_152n },
    // Rounds up: 1 bp of 1 base unit is a full unit.
    { bps: 1, max: 1_000n, amount: 1n, expected: 1n },
    { bps: 100, max: 5_000n, amount: 1_000_000n, expected: 5_000n },
    { bps: 100, max: 5_000n, amount: 0n, expected: 0n },
  ])(
    "withholds $expected of $amount at $bps bp capped at $max",
    ({ bps, max, amount, expected }) => {
      expect(calculateTransferFee(fee(bps, max), amount)).toBe(expected);
    }
  );
});

describe("quoteTransferFeeFor", () => {
  const schedules = [
    fee(0, 0n),
    fee(1, 1_000_000n),
    fee(25, 1_000_000_000n),
    fee(100, 1_000_000n),
    fee(100, 5_000n),
    fee(5_000, 10n ** 12n),
    fee(9_999, 10n ** 12n),
    fee(10_000, 7_000n),
  ];
  const nets = [0n, 1n, 2n, 99n, 1_500_000n, 1_234_567_891n, 10n ** 15n];

  it.each(schedules.flatMap((schedule) => nets.map((net) => ({ schedule, net }))))(
    "delivers exactly $net after the fee ($schedule.transferFeeBasisPoints bp)",
    ({ schedule, net }) => {
      const quote = quoteTransferFeeFor(schedule, net);

      expect(quote.gross - quote.fee).toBe(net);
      // `gross` is the spec's reverse of the fee, so a payer never sends a base
      // unit more than delivering `net` needs: one less stops delivering it.
      // A 100% fee withholds everything, and its reverse is the capped
      // `net + maximumFee` even when a smaller gross would also deliver `net`.
      if (schedule.transferFeeBasisPoints === 10_000) {
        expect(quote.gross).toBe(net + schedule.maximumFee);
      } else if (quote.gross > 0n) {
        const oneLess = quote.gross - 1n;
        expect(oneLess - calculateTransferFee(schedule, oneLess)).toBeLessThan(net);
      }
    }
  );

  it("charges the capped fee once the rate would exceed it", () => {
    expect(quoteTransferFeeFor(fee(100, 5_000n), 1_000_000n)).toEqual({
      net: 1_000_000n,
      gross: 1_005_000n,
      fee: 5_000n,
      pinned: true,
    });
  });

  it("refuses a gross amount outside a u64", () => {
    expect(() => quoteTransferFeeFor(fee(100, 10n), MAX_TOKEN_BASE_UNITS)).toThrow(
      "exceeds the token's range"
    );
  });
});

describe("transferFeeForEpoch", () => {
  const schedule = { older: fee(10, 100n, 0n), newer: fee(50, 500n, 700n) };

  it("applies the older fee before the newer one's epoch and the newer from it", () => {
    expect(transferFeeForEpoch(schedule, 699n)).toBe(schedule.older);
    expect(transferFeeForEpoch(schedule, 700n)).toBe(schedule.newer);
  });
});
