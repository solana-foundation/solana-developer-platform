/**
 * Transaction message construction shared by every SDP build path.
 *
 * Every message SDP assembles itself starts here, so its transaction version
 * is decided in one place. Messages an SDK builds for us (issuance's Mosaic
 * templates) do not pass through it. Size checks use Kit's version-aware
 * helpers at each caller. Lookup-table compression and compute-budget
 * instructions stay with the callers that need them.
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
  type TransactionSigner,
} from "@solana/kit";

/** The version of every transaction message SDP builds. */
const SDP_TRANSACTION_VERSION = 0 as const;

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
