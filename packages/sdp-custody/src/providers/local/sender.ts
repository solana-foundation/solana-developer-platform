import {
  type Address,
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  getBase58Codec,
  signBytes,
} from "@solana/kit";
import type { ProviderResponse, Sender } from "#/provider";
import { SigningError } from "#/signing";
import { encodeLocalBytes, LOCAL_SIGN_PATH, LOCAL_WALLET_PATH, localSignBodySchema } from "./api";

async function parseLocalKeyPair(
  privateKeyBase58: string
): Promise<{ keyPair: Awaited<ReturnType<typeof createKeyPairFromBytes>>; address: Address }> {
  let secretKey: ReturnType<ReturnType<typeof getBase58Codec>["encode"]>;
  try {
    secretKey = getBase58Codec().encode(privateKeyBase58);
  } catch {
    // The decoder's own error quotes its input, so it is not kept as the cause.
    throw new SigningError("Invalid local keypair encoding", "PROVIDER_NOT_CONFIGURED");
  }
  if (secretKey.length !== 64) {
    throw new SigningError(
      `Invalid keypair length: expected 64 bytes, got ${secretKey.length}`,
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  const keyPair = await createKeyPairFromBytes(secretKey);
  return { keyPair, address: await getAddressFromPublicKey(keyPair.publicKey) };
}

/**
 * The address a local key signs as, after the same checks its sender makes.
 *
 * @param privateKeyBase58 - A 64-byte, Base58-encoded Solana keypair.
 */
export async function localKeyAddress(privateKeyBase58: string): Promise<Address> {
  return (await parseLocalKeyPair(privateKeyBase58)).address;
}

/**
 * The sender for a local wallet: it holds the key and answers the local provider's requests
 * in-process, where another provider's sender would reach a network.
 *
 * @param privateKeyBase58 - A 64-byte, Base58-encoded Solana keypair.
 */
export async function createLocalSender(privateKeyBase58: string): Promise<Sender> {
  const { keyPair, address } = await parseLocalKeyPair(privateKeyBase58);

  return async (request): Promise<ProviderResponse> => {
    if (request.method === "GET" && request.path === LOCAL_WALLET_PATH) {
      return { status: 200, body: { address } };
    }
    if (request.method === "POST" && request.path === LOCAL_SIGN_PATH) {
      const body = localSignBodySchema.safeParse(request.body);
      if (!body.success) return { status: 400, body: null };
      const signature = await signBytes(keyPair.privateKey, body.data.message);
      return { status: 200, body: { signature: encodeLocalBytes(signature) } };
    }
    return { status: 404, body: null };
  };
}
