import { createPrivateKey, type KeyObject } from "node:crypto";
import { z } from "zod";
import type { SafeProxyProvider } from "@/endpoints/providers";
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

export const fireblocksApiKeySchema = z.strictObject({ apiKey: fireblocksPayload.shape.apiKey });

const fireblocksKeyOnly = z.strictObject({ apiSecretPem: fireblocksPayload.shape.apiSecretPem });

/** What a stored Fireblocks version holds: the CSR key alone, or a key with its API key. */
export type StoredFireblocksVersion =
  | { holds: "key_only"; apiSecretPem: string }
  | { holds: "api_key" }
  | { holds: "other" };

export function storedFireblocksVersion(text: string): StoredFireblocksVersion {
  const keyOnly = parseStored(fireblocksKeyOnly, text);
  if (keyOnly !== null) return { holds: "key_only", apiSecretPem: keyOnly.apiSecretPem };
  return parseStored(fireblocksPayload, text) === null ? { holds: "other" } : { holds: "api_key" };
}

/**
 * The credential a stored payload holds, or null when it does not parse as `provider`'s.
 * Keys beyond the provider's authentication (older payloads carry some) are ignored.
 */
export async function credentialFromPayload(
  provider: SafeProxyProvider,
  text: string
): Promise<ProviderCredential | null> {
  switch (provider) {
    case "privy": {
      const privy = parseStored(privyPayload, text);
      return privy === null ? null : { provider, privy };
    }
    case "fireblocks": {
      const stored = parseStored(fireblocksPayload, text);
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
