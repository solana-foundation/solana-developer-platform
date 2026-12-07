import {
  type Address,
  createKeyPairFromPrivateKeyBytes,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase58Decoder,
} from "@solana/kit";

/** A deployment signing key for `local` custody, as `CUSTODY_PRIVATE_KEY` holds it. */
export interface TestLocalCustodyKey {
  /** The 64-byte keypair, Base58-encoded. */
  privateKeyBase58: string;
  address: Address;
  keys: CryptoKeyPair;
}

/** A fresh `local` deployment key the test also holds, so it can check what the key signed. */
export async function generateTestLocalCustodyKey(): Promise<TestLocalCustodyKey> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const keys = await createKeyPairFromPrivateKeyBytes(seed);
  const address = await getAddressFromPublicKey(keys.publicKey);
  const privateKeyBase58 = getBase58Decoder().decode(
    new Uint8Array([...seed, ...getAddressEncoder().encode(address)])
  );
  return { privateKeyBase58, address, keys };
}
