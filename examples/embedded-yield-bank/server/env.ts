import "server-only";

import { getBase58Codec } from "@solana/codecs";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { z } from "zod";

/**
 * http serves a local SDP API or RPC only. Every deployed origin carries the
 * Bearer key and the transactions the demo wallet is asked to sign, so a
 * cleartext hop there would let anything on the path read the key and swap
 * those payloads for drain transactions the demo would sign.
 */
function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    hostname === "127.0.0.1" ||
    hostname.endsWith(".localhost")
  );
}

function secureUrl(variableName: string) {
  return z.url().refine(
    (value) => {
      try {
        const { protocol, hostname } = new URL(value);
        return (
          protocol === "https:" ||
          (protocol === "http:" && isLoopbackHostname(hostname))
        );
      } catch {
        return false;
      }
    },
    {
      message: `${variableName} must be an https URL (http is allowed only for a loopback host)`,
    }
  );
}

const configSchema = z.object({
  SDP_API_BASE_URL: secureUrl("SDP_API_BASE_URL").default(
    "http://127.0.0.1:8787"
  ),
  SDP_API_KEY: z.string().min(1, "SDP_API_KEY is required"),
  DEMO_WALLET_PRIVATE_KEY: z
    .string()
    .min(1, "DEMO_WALLET_PRIVATE_KEY is required"),
  DEMO_FEE_PAYER_PRIVATE_KEY: z.string().min(1).optional(),
  DEMO_STRATEGY_ID: z.string().min(1).optional(),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet-beta"]).default("devnet"),
  SOLANA_RPC_URL: secureUrl("SOLANA_RPC_URL").default(
    "https://api.devnet.solana.com"
  ),
});

export type DemoConfig = z.infer<typeof configSchema>;

let cachedConfig: DemoConfig | undefined;
let cachedSigner: KeyPairSigner | undefined;
let cachedFeePayerSigner: KeyPairSigner | null | undefined;

/** Validates one environment's demo configuration, refusing insecure remote origins. */
export function parseDemoConfig(
  env: Record<string, string | undefined>
): DemoConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const messages = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid demo configuration: ${messages}`);
  }
  return result.data;
}

export function getConfig(): DemoConfig {
  cachedConfig ??= parseDemoConfig(process.env);
  return cachedConfig;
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
