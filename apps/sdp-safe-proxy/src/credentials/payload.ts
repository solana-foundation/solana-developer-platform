import { createPrivateKey, type KeyObject } from "node:crypto";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/types/custody-clusters";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { ProviderCredential } from "@/provider-auth";

const MIN_FIREBLOCKS_KEY_BITS = 2048;

const privyPayload = z.object({
  appId: z.string().min(1).max(4096),
  appSecret: z.string().min(1).max(4096),
});

const fireblocksPayload = z.object({
  apiKey: z.string().min(1).max(4096),
  apiSecretPem: z.string().min(1).max(16384),
});

/** What a caller may store: exactly the provider's authentication, nothing else. */
export const credentialWriteSchema = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("privy"), payload: z.strictObject(privyPayload.shape) }),
  z.strictObject({
    provider: z.literal("fireblocks"),
    payload: z.strictObject(fireblocksPayload.shape),
  }),
]);
export type CredentialWrite = z.infer<typeof credentialWriteSchema>;

/**
 * The provider's half of a credential whose key Safe Proxy generated: stored joined to the key
 * held at `secretRef`, the ref `generate` answered.
 */
export const generatedKeyWriteSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("fireblocks"),
    secretRef: z.string().min(1).max(1024),
    payload: z.strictObject({ apiKey: fireblocksPayload.shape.apiKey }),
  }),
]);
export type GeneratedKeyWrite = z.infer<typeof generatedKeyWriteSchema>;

/** What `generate` makes a key for. */
export const generateSchema = z.strictObject({ provider: z.literal("fireblocks") });

function fireblocksKey(pem: string): CryptoKey | null {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (error) {
    // Node names every key it cannot parse with a code; anything else is not about the key.
    if (error instanceof Error && "code" in error) return null;
    throw error;
  }
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (key.asymmetricKeyType !== "rsa" || bits === undefined || bits < MIN_FIREBLOCKS_KEY_BITS) {
    return null;
  }
  return key.toCryptoKey({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/** The JSON text to store, or null when the payload would not authenticate as its provider. */
export function storablePayload(write: CredentialWrite): string | null {
  switch (write.provider) {
    case "privy":
      return JSON.stringify(write.payload);
    case "fireblocks":
      return fireblocksKey(write.payload.apiSecretPem) === null
        ? null
        : JSON.stringify(write.payload);
    default: {
      const unreachable: never = write;
      return unreachable;
    }
  }
}

function parseStored<Schema extends z.ZodType>(
  schema: Schema,
  text: string
): z.infer<Schema> | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export function platformCredentialFromPayload(
  provider: SafeProxyProvider,
  text: string
): ProviderCredential | null {
  switch (provider) {
    case "privy": {
      const privy = parseStored(z.strictObject(privyPayload.shape), text);
      return privy === null ? null : { provider, privy };
    }
    case "fireblocks": {
      const stored = parseStored(z.strictObject(fireblocksPayload.shape), text);
      if (stored === null) return null;
      const privateKey = fireblocksKey(stored.apiSecretPem);
      return privateKey === null
        ? null
        : { provider, fireblocks: { apiKey: stored.apiKey, privateKey } };
    }
    default: {
      const unreachable: never = provider;
      return unreachable;
    }
  }
}

// Older Fireblocks payloads also name the asset they were stored for.
const storedFireblocksPayload = fireblocksPayload.extend({ assetId: z.string().optional() });

const fireblocksKeyOnly = z.strictObject({ apiSecretPem: fireblocksPayload.shape.apiSecretPem });

/** The JSON text `generate` stores: the key alone, which cannot authenticate a forwarded call. */
export function generatedKeyPayload(apiSecretPem: string): string {
  return JSON.stringify({ apiSecretPem });
}

/** The key a stored version holds when it is a key `generate` made, else null. */
export function generatedFireblocksKey(text: string): string | null {
  const keyOnly = parseStored(fireblocksKeyOnly, text);
  return keyOnly === null ? null : keyOnly.apiSecretPem;
}

export const fireblocksApiKeySchema = fireblocksPayload.shape.apiKey;

export type GeneratedKeyCredential =
  | { kind: "credential"; credential: ProviderCredential }
  | { kind: "not_generated_key" }
  | { kind: "unusable" };

export function generatedKeyCredential(text: string, apiKey: string): GeneratedKeyCredential {
  const apiSecretPem = generatedFireblocksKey(text);
  if (apiSecretPem === null) return { kind: "not_generated_key" };
  const privateKey = fireblocksKey(apiSecretPem);
  if (privateKey === null) return { kind: "unusable" };
  return {
    kind: "credential",
    credential: { provider: "fireblocks", fireblocks: { apiKey, privateKey } },
  };
}

/**
 * The credential a stored payload holds for `cluster`, or null when it does not parse as
 * `provider`'s or was stored for another cluster's asset. Other keys older payloads carry
 * are ignored.
 */
export async function credentialFromPayload(
  provider: SafeProxyProvider,
  cluster: SolanaCluster,
  text: string
): Promise<ProviderCredential | null> {
  switch (provider) {
    case "privy": {
      const privy = parseStored(privyPayload, text);
      return privy === null ? null : { provider, privy };
    }
    case "fireblocks": {
      const stored = parseStored(storedFireblocksPayload, text);
      if (stored === null) return null;
      if (
        stored.assetId !== undefined &&
        stored.assetId !== CUSTODY_CLUSTER_CONFIG[cluster].fireblocks.nativeAsset
      ) {
        return null;
      }
      const privateKey = fireblocksKey(stored.apiSecretPem);
      return privateKey === null
        ? null
        : { provider, fireblocks: { apiKey: stored.apiKey, privateKey } };
    }
    default: {
      const unreachable: never = provider;
      return unreachable;
    }
  }
}
