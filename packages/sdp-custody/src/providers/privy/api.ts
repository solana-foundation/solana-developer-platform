import {
  type Address,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  isAddress,
  type SignatureBytes,
  type SignaturesMap,
  signatureBytes,
  type Transaction,
} from "@solana/kit";
import { z } from "zod";

/** https://docs.privy.io/api-reference/wallets/get */
export function privyWalletPath(walletId: string): string {
  return `/wallets/${encodeURIComponent(walletId)}`;
}

/** https://docs.privy.io/api-reference/wallets/solana/sign-transaction */
export function privyRpcPath(walletId: string): string {
  return `/wallets/${encodeURIComponent(walletId)}/rpc`;
}

export const privyWalletAnswerSchema = z.object({
  chain_type: z.literal("solana"),
  address: z.string().refine(isAddress),
});

export function privySignTransactionBody(transaction: Transaction): Record<string, unknown> {
  return {
    chain_type: "solana",
    method: "signTransaction",
    params: { encoding: "base64", transaction: getBase64EncodedWireTransaction(transaction) },
  };
}

export const privySignTransactionAnswerSchema = z.object({
  method: z.literal("signTransaction"),
  data: z.object({ encoding: z.literal("base64").optional(), signed_transaction: z.base64() }),
});

/**
 * The signature `address` holds in a signed transaction Privy returned, or null when it holds
 * none or is not a transaction. The rest of the returned transaction, its message included, is not used.
 */
export function signatureFromSignedTransaction(
  signedTransaction: string,
  address: Address
): SignatureBytes | null {
  let signatures: SignaturesMap;
  try {
    signatures = getTransactionDecoder().decode(
      getBase64Encoder().encode(signedTransaction)
    ).signatures;
  } catch {
    return null;
  }
  const signature = signatures[address];
  return signature ? signatureBytes(new Uint8Array(signature)) : null;
}
