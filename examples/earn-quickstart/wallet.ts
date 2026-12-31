import { readFile } from "node:fs/promises";
import {
  createKeyPairSignerFromBytes,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  partiallySignTransaction,
} from "@solana/kit";

export interface Wallet {
  address: string;
  /** Adds this wallet's signature to a base64 transaction and changes nothing else. */
  sign: (transaction: string) => Promise<string>;
}

/**
 * Opens a wallet file written by `solana-keygen`.
 *
 * @param path - The file, a JSON array of the key pair's 64 bytes.
 * @returns The wallet's address and signer.
 */
export async function openWallet(path: string): Promise<Wallet> {
  const bytes: number[] = JSON.parse(await readFile(path, "utf8"));
  const { address, keyPair } = await createKeyPairSignerFromBytes(new Uint8Array(bytes));
  return {
    address,
    sign: async (transaction) => {
      const unsigned = getTransactionDecoder().decode(getBase64Encoder().encode(transaction));
      return getBase64EncodedWireTransaction(await partiallySignTransaction([keyPair], unsigned));
    },
  };
}
