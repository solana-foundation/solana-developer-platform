/**
 * Transaction message construction shared by every SDP build path.
 *
 * Every message SDP builds starts here, so the transaction version and the
 * size limit that goes with it are decided in one place. Lookup-table
 * compression and compute-budget instructions stay with the callers that need
 * them.
 */

import {
  type Address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  TRANSACTION_SIZE_LIMIT,
  type TransactionSigner,
} from "@solana/kit";

/** The version of every transaction message SDP builds. */
export const SDP_TRANSACTION_VERSION = 0 as const;

/** A recent blockhash and the last block height at which it is valid. */
export type BlockhashLifetime = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0];

interface TransactionMessageInput<TInstructions extends readonly Instruction[]> {
  lifetime: BlockhashLifetime;
  instructions: TInstructions;
}

/** Build a message whose fee payer signs elsewhere (custody, a sponsor or the caller). */
export function buildTransactionMessage<const TInstructions extends readonly Instruction[]>(
  input: TransactionMessageInput<TInstructions> & { feePayer: Address }
) {
  return pipe(
    createTransactionMessage({ version: SDP_TRANSACTION_VERSION }),
    (m) => setTransactionMessageFeePayer(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendTransactionMessageInstructions(input.instructions, m)
  );
}

/** Build a message whose fee payer is a signer attached to the message. */
export function buildTransactionMessageWithFeePayerSigner<
  const TInstructions extends readonly Instruction[],
>(input: TransactionMessageInput<TInstructions> & { feePayer: TransactionSigner }) {
  return pipe(
    createTransactionMessage({ version: SDP_TRANSACTION_VERSION }),
    (m) => setTransactionMessageFeePayerSigner(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendTransactionMessageInstructions(input.instructions, m)
  );
}

/**
 * The most bytes a serialized transaction may hold, signatures included, for
 * the version SDP builds (legacy and v0 share one limit). Kit 8 removes this
 * constant: replace it with `getTransactionSizeLimit` when moving off v0.
 */
export const SDP_TRANSACTION_SIZE_LIMIT_BYTES: number = TRANSACTION_SIZE_LIMIT;
