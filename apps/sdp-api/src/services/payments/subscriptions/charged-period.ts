import { getTransaction, type SolanaRpc } from "@sdp/rpc/solana";
import {
  type Address,
  type Decoder,
  type Encoder,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Encoder,
  getConstantDecoder,
  getConstantEncoder,
  getHiddenPrefixDecoder,
  getHiddenPrefixEncoder,
  getI64Decoder,
  getI64Encoder,
  getStructDecoder,
  getStructEncoder,
  getU64Decoder,
  getU64Encoder,
  type ReadonlyUint8Array,
  type Signature,
} from "@solana/kit";
import { findEventAuthorityPda, SUBSCRIPTIONS_PROGRAM_ADDRESS } from "@solana/subscriptions";

/**
 * The subscriptions program's `SubscriptionTransferEvent`, which `transfer_subscription` emits
 * after the pull as a self-CPI signed by the event authority PDA (`event_engine::emit_event`).
 * The inner instruction's data is the Anchor event tag `sha256("anchor:event")[..8]` (little
 * endian `0x1d9acb512ea545e4`), the event discriminator `2`, then the packed fields below.
 */
export interface SubscriptionTransferEvent {
  subscription: Address;
  plan: Address;
  delegator: Address;
  mint: Address;
  amount: bigint;
  /** Start of the period the program charged, in seconds. */
  periodStartTs: bigint;
  /** End of that period, in seconds; the program caps it at the plan's end. */
  periodEndTs: bigint;
  amountPulledInPeriod: bigint;
  receiver: Address;
  receiverTokenAccount: Address;
  puller: Address;
}

/** The event tag and the `SubscriptionTransfer` discriminator that open the event's data. */
const SUBSCRIPTION_TRANSFER_EVENT_PREFIX = new Uint8Array([228, 69, 165, 46, 81, 203, 154, 29, 2]);

/** The prefix (9 bytes), four addresses, four 8-byte integers and three addresses. */
export const SUBSCRIPTION_TRANSFER_EVENT_SIZE = 9 + 32 * 7 + 8 * 4;

/** Decodes a `SubscriptionTransferEvent`'s inner-instruction data, its prefix included. */
export function getSubscriptionTransferEventDecoder(): Decoder<SubscriptionTransferEvent> {
  return getHiddenPrefixDecoder(
    getStructDecoder([
      ["subscription", getAddressDecoder()],
      ["plan", getAddressDecoder()],
      ["delegator", getAddressDecoder()],
      ["mint", getAddressDecoder()],
      ["amount", getU64Decoder()],
      ["periodStartTs", getI64Decoder()],
      ["periodEndTs", getI64Decoder()],
      ["amountPulledInPeriod", getU64Decoder()],
      ["receiver", getAddressDecoder()],
      ["receiverTokenAccount", getAddressDecoder()],
      ["puller", getAddressDecoder()],
    ]),
    [getConstantDecoder(SUBSCRIPTION_TRANSFER_EVENT_PREFIX)]
  );
}

/** Encodes a `SubscriptionTransferEvent` as the program emits it, its prefix included. */
export function getSubscriptionTransferEventEncoder(): Encoder<SubscriptionTransferEvent> {
  return getHiddenPrefixEncoder(
    getStructEncoder([
      ["subscription", getAddressEncoder()],
      ["plan", getAddressEncoder()],
      ["delegator", getAddressEncoder()],
      ["mint", getAddressEncoder()],
      ["amount", getU64Encoder()],
      ["periodStartTs", getI64Encoder()],
      ["periodEndTs", getI64Encoder()],
      ["amountPulledInPeriod", getU64Encoder()],
      ["receiver", getAddressEncoder()],
      ["receiverTokenAccount", getAddressEncoder()],
      ["puller", getAddressEncoder()],
    ]),
    [getConstantEncoder(SUBSCRIPTION_TRANSFER_EVENT_PREFIX)]
  );
}

/**
 * Decodes inner-instruction data as a `SubscriptionTransferEvent`, or answers null when it is
 * another event or not an event at all.
 */
export function decodeSubscriptionTransferEvent(
  data: ReadonlyUint8Array
): SubscriptionTransferEvent | null {
  if (data.length !== SUBSCRIPTION_TRANSFER_EVENT_SIZE) return null;
  try {
    return getSubscriptionTransferEventDecoder().decode(data);
  } catch {
    // The constant prefix did not match: another event of the same size.
    return null;
  }
}

/**
 * The period a confirmed `transferSubscription` pull charged, read from the event it emitted.
 * The program picks the period when the pull executes, so a pull built just before a rollover can
 * charge the next one.
 *
 * Only an inner instruction to the subscriptions program whose first account is its event
 * authority counts: only the program can sign as that PDA, so no other instruction can forge it.
 *
 * @returns The charged period, or null when the transaction is not readable yet, failed, or
 *   carries no transfer event for `subscriptionPda`: the caller leaves the pull unresolved.
 */
export async function readChargedSubscriptionPeriod(
  rpc: SolanaRpc,
  input: { signature: Signature; subscriptionPda: Address }
): Promise<{ startTs: bigint; endTs: bigint } | null> {
  const [transaction, [eventAuthority]] = await Promise.all([
    getTransaction(rpc, input.signature, "confirmed"),
    findEventAuthorityPda(),
  ]);
  if (transaction === null || transaction.err !== null) return null;
  for (const instruction of transaction.instructions) {
    if (
      instruction.programId !== SUBSCRIPTIONS_PROGRAM_ADDRESS ||
      instruction.accounts[0] !== eventAuthority ||
      typeof instruction.data !== "string"
    ) {
      continue;
    }
    const event = decodeSubscriptionTransferEvent(getBase58Encoder().encode(instruction.data));
    if (event !== null && event.subscription === input.subscriptionPda) {
      return { startTs: event.periodStartTs, endTs: event.periodEndTs };
    }
  }
  return null;
}
