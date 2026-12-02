import { SigningError } from "#/signing";
import type { KeychainUtilaConfig } from "./keychain-config";

export interface UtilaEnv {
  UTILA_SERVICE_ACCOUNT_EMAIL?: string;
  UTILA_SERVICE_ACCOUNT_PRIVATE_KEY?: string;
  UTILA_VAULT_ID?: string;
  UTILA_POLL_INTERVAL_MS?: string;
  UTILA_MAX_POLL_ATTEMPTS?: string;
  UTILA_DESIGNATED_SIGNERS?: string;
}

interface BuildUtilaConfigOptions {
  vaultId?: string;
}

export function buildKeychainUtilaConfig(
  env: UtilaEnv,
  options: BuildUtilaConfigOptions
): KeychainUtilaConfig {
  const serviceAccountEmail = env.UTILA_SERVICE_ACCOUNT_EMAIL;
  const serviceAccountPrivateKeyPem = env.UTILA_SERVICE_ACCOUNT_PRIVATE_KEY;
  const vaultId = options.vaultId ?? env.UTILA_VAULT_ID;

  if (!serviceAccountEmail || !serviceAccountPrivateKeyPem || !vaultId) {
    throw new SigningError(
      "Utila configuration is missing service account credentials or vault ID",
      "PROVIDER_NOT_CONFIGURED"
    );
  }

  return {
    serviceAccountEmail,
    serviceAccountPrivateKeyPem,
    vaultId,
    pollIntervalMs: parseOptionalPositiveInteger(
      env.UTILA_POLL_INTERVAL_MS,
      "UTILA_POLL_INTERVAL_MS"
    ),
    maxPollAttempts: parseOptionalPositiveInteger(
      env.UTILA_MAX_POLL_ATTEMPTS,
      "UTILA_MAX_POLL_ATTEMPTS"
    ),
    designatedSigners: parseCsvList(env.UTILA_DESIGNATED_SIGNERS),
  };
}

function parseOptionalPositiveInteger(
  value: string | undefined,
  envVarName: string
): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new SigningError(`${envVarName} must be a positive integer`, "INVALID_REQUEST");
  }
  return parsed;
}

function parseCsvList(value: string | undefined): string[] | undefined {
  const items = value
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items && items.length > 0 ? items : undefined;
}
