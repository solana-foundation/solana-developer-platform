import { SUBSCRIPTION_TRANSFER_DEVNET_FIXTURE_MINT } from "@sdp/types/well-known-tokens";
import { getBase58Encoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { subscriptionTransferEventCodec } from "./collection";

/**
 * The emit-event inner instruction data of a real subscription pull on devnet
 * (4nSpyudWGa3FyHcP9dziAKfFkwZjjgpTjJnQXm7EzSiSLGtrbmtoZR2ZGUQLT7NLGNtwT5mme8gpWTdg9jYtBp4c),
 * exactly as `getTransaction` returned it. The expected fields come from that transaction's
 * `TransferSubscription` instruction and the subscription account it updated, not from the codec.
 */
const DEVNET_SUBSCRIPTION_TRANSFER_EVENT =
  "bP1CZ4NSS5AMsBKDi368c3icixtQkvUJbUrk26JzS943o16U71xZeotnpq9gBPCV4ZMiNFLjqnEhd9XwtY1QnZ2S2xxMPCbHUnUVeHcQEGGhXDgueSARy2m8QKSDrAJNKkSMAJWHoV589ytEGMNvjJGu88eaEzXM7PxsFd98HWbLiCVvShVG2e4ZZXw59FHRhk14BTvpe3ijdpZiaqqwV8qavvMdyxiNnHtipcKXgH3QKG7nRJ6mvKGGGn3kCC3DVPzMAgBP7zk2h3EfDumkhL25SrkaVJoHN15R5qrQnLUpZRtmxFq1k5Fft3fwN6NxVbRDkd5scgEtYjygYtYqZ6NJ5dj3AU9ojzcbv5Dsbu";

describe("subscriptionTransferEventCodec", () => {
  const bytes = getBase58Encoder().encode(DEVNET_SUBSCRIPTION_TRANSFER_EVENT);

  it("decodes a transfer event the deployed program emitted", () => {
    expect(bytes.length).toBe(subscriptionTransferEventCodec.fixedSize);
    expect(subscriptionTransferEventCodec.decode(bytes)).toEqual({
      subscription: "8i3NwGPhsN7zvzjEhQpd5dmvaFsi46ThNfcErdqP1v9a",
      plan: "5NTLGbnWKPhjXFRdyEEP81TCjKCVv8pMFZQ8atkWjxCs",
      delegator: "7qmHjQdGrjpnrPse8sfPq5wtKS5d4oWYi6hFUQXQjHGD",
      mint: SUBSCRIPTION_TRANSFER_DEVNET_FIXTURE_MINT,
      amount: 1_000_000n,
      // The subscription account's currentPeriodStartTs after the pull, and one 24-hour period on.
      periodStartTs: 1_797_414_901n,
      periodEndTs: 1_797_414_901n + 24n * 60n * 60n,
      amountPulledInPeriod: 1_000_000n,
      receiver: "eXEjbRYYLgBQxcBuGiMfHVBboX3cukGs91Hy1Km6zHa",
      receiverTokenAccount: "33L3f69D3xhx4zPdnBEBDfJfBP1Zwp11uoJCHXKVomDM",
      puller: "ERaFCmV1kEccLk5C2Uv4GANWrspz82t3p1PSYMjquysV",
    });
  });

  it("encodes the decoded event back to the program's bytes", () => {
    expect(
      subscriptionTransferEventCodec.encode(subscriptionTransferEventCodec.decode(bytes))
    ).toEqual(bytes);
  });

  it("refuses another event of the same length", () => {
    const otherEvent = Uint8Array.from(bytes);
    otherEvent[8] = 1;
    expect(() => subscriptionTransferEventCodec.decode(otherEvent)).toThrow();
  });
});
