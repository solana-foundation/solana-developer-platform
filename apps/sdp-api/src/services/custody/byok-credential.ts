import { createPrivateKey } from "node:crypto";
import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import type { Sender } from "@sdp/custody/provider";
import { checkFireblocksCredential } from "@sdp/custody/providers/fireblocks/credential";
import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { hashString } from "@sdp/payments/hash";
import type { ByokCustodyProvider } from "@sdp/types/custody";
import { z } from "zod";
import { badRequest, internalError } from "@/lib/errors";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";
import { providerCheckSender } from "@/services/custody/signing/admitted-signer";

export const privyAuthenticationSchema = z
  .object({
    appId: z.string().trim().min(1).max(4096),
    appSecret: z.string().min(1).max(4096),
  })
  .strict();

const fireblocksAuthenticationSchema = z
  .object({
    apiKey: z.string().trim().min(1).max(4096),
    apiSecretPem: z.string().trim().min(1).max(16384),
    vaultAccountId: z.string().trim().regex(/^\d+$/).max(100),
  })
  .strict();

export const fireblocksRegistrationSchema = fireblocksAuthenticationSchema
  .omit({ apiSecretPem: true })
  .extend({ signingKeyId: z.string().regex(/^fbcsr_[a-f0-9-]{36}$/) })
  .strict();

export const byokRegistrationSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("privy"), fields: privyAuthenticationSchema }).strict(),
  z.object({ provider: z.literal("fireblocks"), fields: fireblocksRegistrationSchema }).strict(),
]);
export type ByokRegistration = z.infer<typeof byokRegistrationSchema>;
export type ByokCredentialFields = ByokRegistration["fields"];

export type ByokCredentialSecretFields =
  | z.infer<typeof privyAuthenticationSchema>
  | z.infer<typeof fireblocksAuthenticationSchema>;
const privyCredentialSchema = privyAuthenticationSchema.extend({ provider: z.literal("privy") });
const fireblocksCredentialSchema = fireblocksAuthenticationSchema.extend({
  provider: z.literal("fireblocks"),
});
const byokCredentialAuthenticationSchema = z.discriminatedUnion("provider", [
  privyCredentialSchema,
  fireblocksCredentialSchema,
]);
export type ByokCredentialAuthentication = z.infer<typeof byokCredentialAuthenticationSchema>;

/**
 * A stored payload. Fireblocks payloads written before the native asset came from the cluster
 * still carry it as `assetId`; reading one requires it to be the current cluster's native asset.
 */
const storedByokCredentialSchema = z.discriminatedUnion("provider", [
  privyCredentialSchema,
  fireblocksCredentialSchema.extend({ assetId: z.string().optional() }),
]);

export function credentialPayload(
  provider: ByokCustodyProvider,
  fields: ByokCredentialSecretFields
): Record<string, string> {
  switch (provider) {
    case "privy":
      return parseCredentialFields(privyAuthenticationSchema, fields);
    case "fireblocks":
      return fireblocksPayload(parseCredentialFields(fireblocksAuthenticationSchema, fields));
    default: {
      const unhandled: never = provider;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

function parseCredentialFields<Schema extends z.ZodTypeAny>(
  schema: Schema,
  fields: ByokCredentialSecretFields
): z.infer<Schema> {
  const parsed = schema.safeParse(fields);
  if (!parsed.success) throw badRequest("Invalid provider credential fields");
  return parsed.data;
}

/** Accept PKCS#1 and PKCS#8 exports, then store the PKCS#8 form the Fireblocks sender imports. */
function fireblocksPayload(
  fields: z.infer<typeof fireblocksAuthenticationSchema>
): z.infer<typeof fireblocksAuthenticationSchema> {
  let apiSecretPem: string;
  try {
    const key = createPrivateKey(fields.apiSecretPem.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      throw new Error("Invalid RSA key");
    apiSecretPem = key.export({ type: "pkcs8", format: "pem" }).toString();
  } catch {
    throw badRequest("Fireblocks requires an unencrypted RSA private key in PEM format");
  }
  return { ...fields, apiSecretPem };
}

/** Never infer a provider from fields or fall back to deployment credentials. */
export function parseByokCredential(
  provider: string,
  payload: Record<string, unknown>
): ByokCredentialAuthentication {
  // The stored provider owns dispatch; a payload cannot override its discriminator.
  const parsed = storedByokCredentialSchema.safeParse({ ...payload, provider });
  if (!parsed.success) throw internalError("Custody credential payload is unavailable");
  const stored = parsed.data;
  switch (stored.provider) {
    case "privy":
      return stored;
    case "fireblocks": {
      const { assetId, ...credential } = stored;
      if (assetId !== undefined && assetId !== custodyClusterConfig().fireblocks.nativeAsset)
        throw internalError("Custody credential does not match this Solana network");
      return credential;
    }
    default: {
      const unhandled: never = stored;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

type CredentialDisplayMetadata = {
  appIdSuffix?: string;
  apiKeySuffix?: string;
  primaryVaultId?: string;
};

export function credentialDisplayMetadata(
  registration: ByokRegistration
): CredentialDisplayMetadata {
  switch (registration.provider) {
    case "privy": {
      const { appId } = registration.fields;
      return { appIdSuffix: appId.length > 4 ? appId.slice(-4) : undefined };
    }
    case "fireblocks": {
      const { apiKey, vaultAccountId } = registration.fields;
      return {
        apiKeySuffix: apiKey.length > 4 ? apiKey.slice(-4) : undefined,
        primaryVaultId: vaultAccountId,
      };
    }
    default: {
      const unhandled: never = registration;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

export const byokCredentialCheckSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("success"),
      fingerprint: z.string().min(1),
      wallet: z
        .object({ walletId: z.string().min(1), address: z.string().min(1) })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ status: z.enum(["failed", "retry_unknown"]) }).strict(),
]);
export type ByokCredentialCheck = z.infer<typeof byokCredentialCheckSchema>;

/**
 * What a credential authenticates as, computed from the submitted fields before they are stored:
 * the Privy app, or the Fireblocks API user. Never computed from a stored payload.
 */
export async function credentialFingerprint(registration: ByokRegistration): Promise<string> {
  switch (registration.provider) {
    case "privy":
      return getPrivyProviderAccountFingerprint(registration.fields.appId);
    case "fireblocks":
      return `sha256:${await hashString(registration.fields.apiKey.trim())}`;
    default: {
      const unhandled: never = registration;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/** One authenticated provider read; checking a Fireblocks connection never proposes a signature. */
export async function checkByokCredential(
  credential: ByokCredentialAuthentication
): Promise<ByokCredentialCheck> {
  switch (credential.provider) {
    case "privy":
      return checkPrivyByokCredential(credential);
    case "fireblocks":
      return checkFireblocksByokCredential(credential);
    default: {
      const unhandled: never = credential;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function checkPrivyByokCredential(
  credential: Extract<ByokCredentialAuthentication, { provider: "privy" }>
): Promise<ByokCredentialCheck> {
  const status = await checkPrivyCredential(await providerCheckSender(credential));
  return status === "success"
    ? { status, fingerprint: await getPrivyProviderAccountFingerprint(credential.appId) }
    : { status };
}

async function checkFireblocksByokCredential(
  credential: Extract<ByokCredentialAuthentication, { provider: "fireblocks" }>
): Promise<ByokCredentialCheck> {
  let sender: Sender;
  try {
    sender = await providerCheckSender(credential);
  } catch {
    // The stored key is not a usable private key.
    return { status: "failed" };
  }
  const result = await checkFireblocksCredential(sender, credential.vaultAccountId);
  if (result.status !== "success") return result;
  // Vault numbers repeat across workspaces; bind rotation to the actual address.
  const fingerprint = `sha256:${await hashString(JSON.stringify(["fireblocks", custodyClusterConfig().fireblocks.nativeAsset, credential.vaultAccountId, result.address]))}`;
  return {
    status: "success",
    fingerprint,
    wallet: { walletId: `fb_${credential.vaultAccountId}`, address: result.address },
  };
}
