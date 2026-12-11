import {
  address,
  getCompiledTransactionMessageDecoder,
  isTransactionMessageWithDurableNonceLifetime,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type TransactionMessageWithLifetime,
} from "@solana/kit";
import { UnattributedCallError } from "#/outcome";
import type { WalletRef } from "#/provider";

const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
type Message = TransactionMessage & TransactionMessageWithFeePayer & TransactionMessageWithLifetime;

/** Fireblocks must be able to replace the message lifetime without invalidating another signer. */
export function assertFireblocksAsyncInput({
  transaction,
  wallet,
}: {
  transaction: Transaction;
  wallet: WalletRef;
}) {
  const signers = Object.keys(transaction.signatures);
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (
    signers.length !== 1 ||
    signers[0] !== wallet.address ||
    transaction.signatures[wallet.address] !== null ||
    message.staticAccounts[0] !== wallet.address
  )
    throw new UnattributedCallError({ kind: "rejected" }, null);
}

function instructions(message: Message, skipNonce: boolean) {
  return message.instructions
    .slice(skipNonce ? 1 : 0)
    .filter((instruction) => instruction.programAddress !== COMPUTE_BUDGET_PROGRAM)
    .map((instruction) => ({
      programAddress: instruction.programAddress,
      data: instruction.data === undefined ? [] : Array.from(instruction.data),
      accounts:
        instruction.accounts === undefined
          ? []
          : instruction.accounts.map(({ address, role }) => ({ address, role })),
    }));
}

/** Only nonce and compute-budget changes are admitted; every value-bearing instruction stays exact. */
export function verifyFireblocksAsyncExecution(requested: Message, executed: Message): void {
  if (
    requested.feePayer.address !== executed.feePayer.address ||
    !isTransactionMessageWithDurableNonceLifetime(executed) ||
    JSON.stringify(instructions(requested, false)) !== JSON.stringify(instructions(executed, true))
  )
    throw new UnattributedCallError({ kind: "conflict", reason: "other_request" }, null);
}
