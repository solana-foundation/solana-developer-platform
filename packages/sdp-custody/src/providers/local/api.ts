import { getBase64Codec, isAddress, isSignatureBytes, type ReadonlyUint8Array } from "@solana/kit";
import { z } from "zod";

const base64 = getBase64Codec();

/** The two requests a local wallet answers. Its sender plays the provider and holds the key. */
export const LOCAL_WALLET_PATH = "/wallet";
export const LOCAL_SIGN_PATH = "/sign";

export const localWalletAnswerSchema = z.object({ address: z.string().refine(isAddress) });

export const localSignBodySchema = z.object({
  message: z.base64().transform((message) => base64.encode(message)),
});

export const localSignAnswerSchema = z.object({
  signature: z
    .base64()
    .transform((signature) => base64.encode(signature))
    .refine(isSignatureBytes),
});

export function encodeLocalBytes(bytes: ReadonlyUint8Array): string {
  // Copied into its own buffer: the installed Kit encodes a view's whole backing buffer.
  return base64.decode(new Uint8Array(bytes));
}
