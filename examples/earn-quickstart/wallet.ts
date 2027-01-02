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
 * @throws When the file holds anything but one key pair.
 */
export async function openWallet(path: string): Promise<Wallet> {
  const bytes: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(bytes)) throw new Error(`${path} is not a solana-keygen wallet file`);
  // Kit refuses bytes that aren't 64 long, or whose two halves aren't one key pair.
  const { address, keyPair } = await createKeyPairSignerFromBytes(Uint8Array.from(bytes));
  return {
    address,
    sign: async (transaction) => {
      const unsigned = getTransactionDecoder().decode(getBase64Encoder().encode(transaction));
      return getBase64EncodedWireTransaction(await partiallySignTransaction([keyPair], unsigned));
    },
  };
}
