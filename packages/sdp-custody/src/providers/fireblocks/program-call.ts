import {
  address,
  getCompiledTransactionMessageDecoder,
  isSignerRole,
  isTransactionMessageWithDurableNonceLifetime,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type TransactionMessageWithLifetime,
} from "@solana/kit";
import { UnattributedCallError } from "#/outcome";
import type { AsyncExecutionComparison, WalletRef } from "#/provider";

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

// Extra instructions can elevate transaction-wide account roles. Even a partial
// overlap must keep the hold, but only exact roles and order qualify for accounting.
function instructionIdentity({
  programAddress,
  data,
  accounts,
}: ReturnType<typeof instructions>[number]) {
  return JSON.stringify([programAddress, data, accounts.map(({ address }) => address)]);
}

export function verifyFireblocksAsyncExecution(
  requested: Message,
  executed: Message
): AsyncExecutionComparison {
  const nonce = isTransactionMessageWithDurableNonceLifetime(executed);
  const approved = instructions(requested, false);
  const landed = instructions(executed, nonce);
  if (JSON.stringify(approved) !== JSON.stringify(landed)) {
    const identities = new Set(landed.map(instructionIdentity));
    return {
      kind: "instruction_mismatch",
      hasRequestedInstruction: approved.some((ix) => identities.has(instructionIdentity(ix))),
    };
  }
  const payer = executed.feePayer.address;
  const changedPayer = payer !== requested.feePayer.address;
  if (!changedPayer && nonce) return { kind: "matched" };
  // A different payer cannot stand in for the approving wallet's signature.
  if (
    changedPayer &&
    !landed.some((ix) =>
      ix.accounts.some(
        (account) => account.address === requested.feePayer.address && isSignerRole(account.role)
      )
    )
  )
    return { kind: "instruction_mismatch", hasRequestedInstruction: true };
  return {
    kind: "envelope_mismatch",
    feePayer: changedPayer ? payer : null,
    lifetime: nonce ? null : "blockhash",
  };
}
