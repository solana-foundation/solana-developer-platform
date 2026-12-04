import { normalizePem } from "@sdp/custody/shared/common";
import { SigningError } from "@sdp/custody/signing";
import { assertLocalSigningAllowed, type SigningConfigRecord } from "@/services/adapters/signing";
import { type CustodyCipher, createCustodyCipher } from "@/services/custody-cipher/cipher-router";
import type { Env } from "@/types/env";
import type { CustodySenderCredential } from "./custody-sender";

export interface LocalProviderConfig {
  provider: "local";
}

export interface FireblocksProviderConfig {
  provider: "fireblocks";
}

export interface PrivyProviderConfig {
  provider: "privy";
}

export interface CoinbaseCdpProviderConfig {
  provider: "coinbase_cdp";
}

export interface ParaProviderConfig {
  provider: "para";
}

export interface TurnkeyProviderConfig {
  provider: "turnkey";
}

export interface DfnsProviderConfig {
  provider: "dfns";
}

export interface IbmHavenProviderConfig {
  provider: "ibm_haven";
}

export interface UtilaProviderConfig {
  provider: "utila";
}

export type ProviderConfigRecord =
  | LocalProviderConfig
  | FireblocksProviderConfig
  | PrivyProviderConfig
  | CoinbaseCdpProviderConfig
  | ParaProviderConfig
  | TurnkeyProviderConfig
  | DfnsProviderConfig
  | IbmHavenProviderConfig
  | UtilaProviderConfig;

export function managedFireblocksCredential(
  env: Env
): Extract<CustodySenderCredential, { provider: "fireblocks" }> {
  const apiKey = env.FIREBLOCKS_API_KEY;
  const apiSecret = env.FIREBLOCKS_API_SECRET;
  if (!apiKey || !apiSecret) {
    throw new SigningError(
      "Fireblocks environment variables not configured: FIREBLOCKS_API_KEY, FIREBLOCKS_API_SECRET",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  return { provider: "fireblocks", apiKey, apiSecretPem: normalizePem(apiSecret) };
}

/**
 * The deployment's own signing key, the only key a `local` wallet signs with. It exists only in a
 * self-hosted deployment, and is checked for that before it is read.
 */
export function managedLocalCredential(
  env: Env
): Extract<CustodySenderCredential, { provider: "local" }> {
  assertLocalSigningAllowed(env);
  const privateKeyBase58 = env.CUSTODY_PRIVATE_KEY;
  if (!privateKeyBase58) {
    throw new SigningError(
      "Local signing key not configured: CUSTODY_PRIVATE_KEY",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  return { provider: "local", privateKeyBase58 };
}

export async function parseConfigRecord(
  env: Env,
  orgId: string,
  record: SigningConfigRecord,
  cipher: CustodyCipher = createCustodyCipher(env)
): Promise<ProviderConfigRecord> {
  const parsedDirect = tryParseJson(record.config);
  if (parsedDirect !== null) {
    return coerceProviderConfig(parsedDirect, record.provider);
  }

  try {
    const decrypted = await cipher.decrypt(orgId, record.config);
    const parsedDecrypted = tryParseJson(decrypted);
    if (parsedDecrypted === null) {
      throw new SigningError(
        "Custody configuration must be a valid JSON object",
        "PROVIDER_NOT_CONFIGURED"
      );
    }

    return coerceProviderConfig(parsedDecrypted, record.provider);
  } catch (error) {
    if (error instanceof SigningError) {
      throw error;
    }

    throw new SigningError(
      error instanceof Error ? error.message : "Failed to decrypt custody configuration",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
}

function tryParseJson(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function coerceProviderConfig(
  parsed: unknown,
  recordProvider: SigningConfigRecord["provider"]
): ProviderConfigRecord {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { provider: recordProvider } as ProviderConfigRecord;
  }

  return {
    ...(parsed as Record<string, unknown>),
    provider: recordProvider,
  } as ProviderConfigRecord;
}
