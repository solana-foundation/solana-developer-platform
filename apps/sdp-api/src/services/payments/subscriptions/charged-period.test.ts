import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  decodeSubscriptionTransferEvent,
  getSubscriptionTransferEventEncoder,
  SUBSCRIPTION_TRANSFER_EVENT_SIZE,
  type SubscriptionTransferEvent,
} from "./charged-period";

const event: SubscriptionTransferEvent = {
  subscription: address("8dHEsGLpCZHZbXnFVvqWq4kMfM2pVDuNrXvVJVhQWRGZ"),
  plan: address("7iQJKBEwzBccKMvyZgnPmXfSPJB5XjN7hE2vgGYX5Kkv"),
  delegator: address("9wVmMF2GpxZMsJLxCv2xXWjDWVv8HtqTmKqnZxNKkYTz"),
  mint: address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
  amount: 1_000_000n,
  periodStartTs: 1_700_000_000n,
  periodEndTs: 1_700_003_600n,
  amountPulledInPeriod: 1_000_000n,
  receiver: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
  receiverTokenAccount: address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
  puller: address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
};

describe("decodeSubscriptionTransferEvent", () => {
  it("decodes the program's wire format: tag, discriminator, then the packed fields", () => {
    const bytes = new Uint8Array(getSubscriptionTransferEventEncoder().encode(event));
    expect(bytes.length).toBe(SUBSCRIPTION_TRANSFER_EVENT_SIZE);
    expect([...bytes.slice(0, 9)]).toEqual([228, 69, 165, 46, 81, 203, 154, 29, 2]);
    // period_start_ts sits after the prefix, four addresses and the amount.
    expect(new DataView(bytes.buffer).getBigInt64(9 + 32 * 4 + 8, true)).toBe(1_700_000_000n);
    expect(decodeSubscriptionTransferEvent(bytes)).toEqual(event);
  });

  it("answers null for another event, or data of another size", () => {
    const bytes = new Uint8Array(getSubscriptionTransferEventEncoder().encode(event));
    const other = bytes.slice();
    other[8] = 4;
    expect(decodeSubscriptionTransferEvent(other)).toBeNull();
    expect(decodeSubscriptionTransferEvent(bytes.slice(0, -1))).toBeNull();
  });
});
