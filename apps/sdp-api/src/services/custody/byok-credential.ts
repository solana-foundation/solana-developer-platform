import { createPrivateKey } from "node:crypto";
import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import type { Sender } from "@sdp/custody/provider";
import { checkFireblocksCredential } from "@sdp/custody/providers/fireblocks/credential";
import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { hashString } from "@sdp/payments/hash";
import type { ByokCustodyProvider } from "@sdp/types/custody";
import { z } from "zod";
import { badRequest, internalError } from "@/lib/errors";
import type { CredentialSecretStorageBackend } from "@/services/credential-secret-store";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";
import { providerCheckSender } from "@/services/custody/signing/admitted-signer";
import type { CustodyCredential } from "@/services/custody/signing/safe-proxy-sender";
import type { Env } from "@/types/env";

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

type CredentialDisplayMetadata = {
  appIdSuffix?: string;
  apiKeySuffix?: string;
  primaryVaultId?: string;
};

export function credentialDisplayMetadata(
  provider: ByokCustodyProvider,
  fields: ByokCredentialFields
): CredentialDisplayMetadata {
  switch (provider) {
    case "privy":
      if (!("appId" in fields)) throw internalError("Privy credential fields are unavailable");
      return { appIdSuffix: fields.appId.length > 4 ? fields.appId.slice(-4) : undefined };
    case "fireblocks":
      if (!("apiKey" in fields))
        throw internalError("Fireblocks credential fields are unavailable");
      return {
        apiKeySuffix: fields.apiKey.length > 4 ? fields.apiKey.slice(-4) : undefined,
        primaryVaultId: fields.vaultAccountId,
      };
    default: {
      const unhandled: never = provider;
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
 * The provider account a stored credential is checked against, without its secret: the Privy app
 * its credential row's fingerprint names, or the vault its Fireblocks Connection holds.
 */
export type ByokAccountFields =
  | { provider: "privy"; credentialFingerprint: string }
  | { provider: "fireblocks"; vaultAccountId: string };

/**
 * What a credential authenticates as, computed from the submitted fields before they are stored:
 * the Privy app, or the Fireblocks API user. Never computed from a stored payload.
 */
export async function credentialFingerprint(
  provider: ByokCustodyProvider,
  fields: ByokCredentialFields
): Promise<string> {
  switch (provider) {
    case "privy":
      if (!("appId" in fields)) throw internalError("Privy credential fields are unavailable");
      return getPrivyProviderAccountFingerprint(fields.appId);
    case "fireblocks":
      if (!("apiKey" in fields))
        throw internalError("Fireblocks credential fields are unavailable");
      return `sha256:${await hashString(fields.apiKey.trim())}`;
    default: {
      const unhandled: never = provider;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

/**
 * The exact secret version a stored credential is held under, which Safe Proxy authenticates its
 * requests with. Only a credential in the external secret store has one.
 *
 * @throws 500 for a credential with no stored secret version.
 */
export function byokCredentialRef(row: {
  storageBackend: CredentialSecretStorageBackend;
  secretVersionRef: string | null;
}): CustodyCredential {
  if (row.storageBackend !== "gcp_secret_manager" || row.secretVersionRef === null) {
    throw internalError("Custody credential has no stored secret version");
  }
  return { mode: "byok", ref: row.secretVersionRef };
}

/** One authenticated provider read; checking a Fireblocks connection never proposes a signature. */
export async function checkByokCredential(
  env: Env,
  credential: CustodyCredential,
  account: ByokAccountFields
): Promise<ByokCredentialCheck> {
  const sender = await providerCheckSender(env, { provider: account.provider, credential });
  switch (account.provider) {
    case "privy":
      return checkPrivyByokCredential(sender, account);
    case "fireblocks":
      return checkFireblocksByokCredential(sender, account);
    default: {
      const unhandled: never = account;
      throw new Error(`Unhandled BYOK custody provider: ${String(unhandled)}`);
    }
  }
}

async function checkPrivyByokCredential(
  sender: Sender,
  account: Extract<ByokAccountFields, { provider: "privy" }>
): Promise<ByokCredentialCheck> {
  const status = await checkPrivyCredential(sender);
  return status === "success" ? { status, fingerprint: account.credentialFingerprint } : { status };
}

async function checkFireblocksByokCredential(
  sender: Sender,
  account: Extract<ByokAccountFields, { provider: "fireblocks" }>
): Promise<ByokCredentialCheck> {
  const result = await checkFireblocksCredential(sender, account.vaultAccountId);
  if (result.status !== "success") return result;
  // Vault numbers repeat across workspaces; bind rotation to the actual address.
  const fingerprint = `sha256:${await hashString(JSON.stringify(["fireblocks", custodyClusterConfig().fireblocks.nativeAsset, account.vaultAccountId, result.address]))}`;
  return {
    status: "success",
    fingerprint,
    wallet: { walletId: `fb_${account.vaultAccountId}`, address: result.address },
  };
}
