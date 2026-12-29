import "server-only";

import { getBase58Codec } from "@solana/codecs";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { z } from "zod";

/** Hosts where plain http stays allowed, so the local stack keeps working. */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Whether an SDP origin is safe to send the project's API key to. The demo
 * keeps its key out of the browser and holds it in this origin alone, so a
 * remote origin must be https: over plain http anyone on the path reads the
 * key and can swap the transaction bytes the server signs. Loopback http
 * stays allowed for local development against the local stack.
 */
export function isSecureSdpApiOrigin(candidate: string): boolean {
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

export const configSchema = z.object({
  SDP_API_BASE_URL: z
    .url()
    .refine(
      isSecureSdpApiOrigin,
      "must be https (plain http is only allowed for localhost, 127.0.0.1 or ::1)"
    )
    .default("http://127.0.0.1:8787"),
  SDP_API_KEY: z.string().min(1, "SDP_API_KEY is required"),
  DEMO_WALLET_PRIVATE_KEY: z
    .string()
    .min(1, "DEMO_WALLET_PRIVATE_KEY is required"),
  DEMO_FEE_PAYER_PRIVATE_KEY: z.string().min(1).optional(),
  DEMO_STRATEGY_ID: z.string().min(1).optional(),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet-beta"]).default("devnet"),
  SOLANA_RPC_URL: z.url().default("https://api.devnet.solana.com"),
});

export type DemoConfig = z.infer<typeof configSchema>;

let cachedConfig: DemoConfig | undefined;
let cachedSigner: KeyPairSigner | undefined;
let cachedFeePayerSigner: KeyPairSigner | null | undefined;

export function getConfig(): DemoConfig {
  if (cachedConfig) return cachedConfig;

  const result = configSchema.safeParse(process.env);
  if (!result.success) {
    const messages = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid demo configuration: ${messages}`);
  }

  cachedConfig = result.data;
  return result.data;
}

export async function getDemoSigner(): Promise<KeyPairSigner> {
  if (cachedSigner) return cachedSigner;

  const bytes = decodePrivateKey(
    getConfig().DEMO_WALLET_PRIVATE_KEY,
    "DEMO_WALLET_PRIVATE_KEY"
  );
  cachedSigner = await createKeyPairSignerFromBytes(bytes);
  return cachedSigner;
}

export async function getFeePayerSigner(): Promise<KeyPairSigner | undefined> {
  if (cachedFeePayerSigner !== undefined)
    return cachedFeePayerSigner ?? undefined;

  const privateKey = getConfig().DEMO_FEE_PAYER_PRIVATE_KEY;
  if (!privateKey) {
    cachedFeePayerSigner = null;
    return undefined;
  }

  const bytes = decodePrivateKey(privateKey, "DEMO_FEE_PAYER_PRIVATE_KEY");
  cachedFeePayerSigner = await createKeyPairSignerFromBytes(bytes);
  return cachedFeePayerSigner;
}

export function decodePrivateKey(
  value: string,
  variableName = "DEMO_WALLET_PRIVATE_KEY"
): Uint8Array {
  const trimmed = value.trim();
  let bytes: Uint8Array;

  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      !Array.isArray(parsed) ||
      parsed.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
    ) {
      throw new Error(
        `${variableName} must be a JSON array of bytes or base58`
      );
    }
    bytes = Uint8Array.from(parsed);
  } else {
    bytes = Uint8Array.from(getBase58Codec().encode(trimmed));
  }

  if (bytes.length !== 64) {
    throw new Error(
      `${variableName} must decode to 64 bytes; received ${bytes.length}`
    );
  }

  return bytes;
}
