import { createPrivateKey } from "node:crypto";
import { CUSTODY_CLUSTER_CONFIG } from "@sdp/custody/cluster-config";
import { checkFireblocksCredential } from "@sdp/custody/providers/fireblocks/credential";
import { checkPrivyCredential } from "@sdp/custody/providers/privy/credential";
import { hashString } from "@sdp/payments/hash";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { ByokCustodyProvider } from "@sdp/types/custody";
import { CLUSTER_BY_SDP_ENVIRONMENT } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { badRequest, internalError } from "@/lib/errors";
import { getPrivyProviderAccountFingerprint } from "@/services/custody/privy-credential";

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
/** What is stored for a Fireblocks credential: its authentication plus the cluster's native asset. */
const fireblocksStoredCredentialSchema = fireblocksAuthenticationSchema.extend({
  assetId: z.enum(["SOL", "SOL_TEST"]),
});
type FireblocksStoredCredential = z.infer<typeof fireblocksStoredCredentialSchema>;

const byokCredentialAuthenticationSchema = z.discriminatedUnion("provider", [
  privyAuthenticationSchema.extend({ provider: z.literal("privy") }),
  fireblocksStoredCredentialSchema.extend({ provider: z.literal("fireblocks") }),
]);
export type ByokCredentialAuthentication = z.infer<typeof byokCredentialAuthenticationSchema>;

export function credentialPayload(
  provider: ByokCustodyProvider,
  fields: ByokCredentialSecretFields,
  environment: SdpEnvironment | undefined
): Record<string, string> {
  switch (provider) {
    case "privy":
      return parseCredentialFields(privyAuthenticationSchema, fields);
    case "fireblocks":
      return fireblocksPayload(
        parseCredentialFields(fireblocksAuthenticationSchema, fields),
        environment
      );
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
  fields: z.infer<typeof fireblocksAuthenticationSchema>,
  environment: SdpEnvironment | undefined
): FireblocksStoredCredential {
  if (!environment) throw internalError("Project environment is required");
  let apiSecretPem: string;
  try {
    const key = createPrivateKey(fields.apiSecretPem.replace(/\\n/g, "\n"));
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      throw new Error("Invalid RSA key");
    apiSecretPem = key.export({ type: "pkcs8", format: "pem" }).toString();
  } catch {
    throw badRequest("Fireblocks requires an unencrypted RSA private key in PEM format");
  }
  return {
    ...fields,
    apiSecretPem,
    assetId: CUSTODY_CLUSTER_CONFIG[CLUSTER_BY_SDP_ENVIRONMENT[environment]].fireblocks.nativeAsset,
  };
}

/** Never infer a provider from fields or fall back to deployment credentials. */
export function parseByokCredential(
  provider: string,
  payload: Record<string, unknown>
): ByokCredentialAuthentication {
  // The stored provider owns dispatch; a payload cannot override its discriminator.
  const parsed = byokCredentialAuthenticationSchema.safeParse({ ...payload, provider });
  if (parsed.success) return parsed.data;
  throw internalError("Custody credential payload is unavailable");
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
  const status = await checkPrivyCredential({
    appId: credential.appId,
    appSecret: credential.appSecret,
  });
  return status === "success"
    ? { status, fingerprint: await getPrivyProviderAccountFingerprint(credential.appId) }
    : { status };
}

async function checkFireblocksByokCredential(
  credential: Extract<ByokCredentialAuthentication, { provider: "fireblocks" }>
): Promise<ByokCredentialCheck> {
  const result = await checkFireblocksCredential({
    apiKey: credential.apiKey,
    apiSecretPem: credential.apiSecretPem,
    vaultAccountId: credential.vaultAccountId,
  });
  if (result.status !== "success") return result;
  // Vault numbers repeat across workspaces; bind rotation to the actual address.
  const fingerprint = `sha256:${await hashString(JSON.stringify(["fireblocks", credential.assetId, credential.vaultAccountId, result.address]))}`;
  return {
    status: "success",
    fingerprint,
    wallet: { walletId: `fb_${credential.vaultAccountId}`, address: result.address },
  };
}
