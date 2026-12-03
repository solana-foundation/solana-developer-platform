import {
  type Address,
  getBase64EncodedWireTransaction,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";

/**
 * Privy's answer to a `signTransaction` request: `transaction` returned with `signatures` placed in
 * the signer slots they name. Each address must already be one of the transaction's signers.
 */
export function privySignedTransactionAnswer(
  transaction: Transaction,
  signatures: Readonly<Record<Address, SignatureBytes>>
) {
  const signed: Transaction = {
    ...transaction,
    signatures: { ...transaction.signatures, ...signatures },
  };
  return {
    method: "signTransaction",
    data: { encoding: "base64", signed_transaction: getBase64EncodedWireTransaction(signed) },
  } as const;
}
