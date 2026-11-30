import {
  type Address,
  getPublicKeyFromAddress,
  isSignatureBytes,
  type ReadonlyUint8Array,
  type SignatureBytes,
  verifySignature,
} from "@solana/kit";

/**
 * Whether `signature` is `address`'s Ed25519 signature over exactly `messageBytes`.
 *
 * Callers pass the bytes they compiled and the address on the wallet row, never bytes or an
 * address a provider returned. Both inputs are copied first: on the installed Kit a view shorter
 * than its backing buffer can be verified against the whole buffer.
 */
export async function isSignatureOver(
  address: Address,
  signature: SignatureBytes,
  messageBytes: ReadonlyUint8Array
): Promise<boolean> {
  const signatureCopy = new Uint8Array(signature);
  if (!isSignatureBytes(signatureCopy)) return false;
  const publicKey = await getPublicKeyFromAddress(address);
  return verifySignature(publicKey, signatureCopy, new Uint8Array(messageBytes));
}
