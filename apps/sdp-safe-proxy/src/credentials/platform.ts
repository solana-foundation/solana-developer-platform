import { SAFE_PROXY_PROVIDERS, type SafeProxyProvider } from "@sdp/types/safe-proxy";
import { z } from "zod";
import { FIREBLOCKS } from "@/endpoints/fireblocks";
import { PRIVY } from "@/endpoints/privy";
import { logger } from "@/logger";
import {
  authHeaders,
  type PlatformCredential,
  type PlatformCredentials,
  type ProviderCredential,
} from "@/provider-auth";
import { inReleaseChannel } from "@/utils";
import { platformCredentialFromPayload } from "./payload";
import { versionNumberSchema } from "./ref";
import type { PinnedSecretReader, PinnedSecretVersion } from "./secret-manager";
import { CredentialStoreError } from "./store";

const PIN_SETTINGS = {
  fireblocks: "SAFE_PROXY_PLATFORM_FIREBLOCKS_SECRET_VERSION",
  privy: "SAFE_PROXY_PLATFORM_PRIVY_SECRET_VERSION",
} as const satisfies Record<SafeProxyProvider, string>;

const PLATFORM_CHECK = {
  fireblocks: { host: FIREBLOCKS.hosts.devnet, target: "/v1/vault/accounts_paged?limit=1" },
  privy: { host: PRIVY.hosts.devnet, target: "/v1/wallets?limit=1" },
} as const satisfies Record<SafeProxyProvider, { host: string; target: string }>;

const secretIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);

export type PlatformPins = { [Provider in SafeProxyProvider]: PinnedSecretVersion | null };

type PlatformCheck =
  | { kind: "accepted" }
  | { kind: "refused"; status: number }
  | { kind: "unchecked"; cause: string };

function parsePin(setting: string, projectId: string): PinnedSecretVersion {
  const value = process.env[setting];
  const match =
    value === undefined
      ? null
      : /^projects\/([^/]+)\/secrets\/([^/]+)\/versions\/([^/]+)$/.exec(value);
  const secretId = secretIdSchema.safeParse(match?.[2]);
  const version = versionNumberSchema.safeParse(match?.[3]);
  if (match === null || match[1] !== projectId || !secretId.success || !version.success) {
    throw new Error(`invalid settings: ${setting}`);
  }
  return { projectId, secretId: secretId.data, version: version.data };
}

export function readPlatformPins(projectId: string): PlatformPins {
  const pins: PlatformPins = { fireblocks: null, privy: null };
  for (const provider of SAFE_PROXY_PROVIDERS) {
    if (inReleaseChannel(provider, "managed")) {
      pins[provider] = parsePin(PIN_SETTINGS[provider], projectId);
    }
  }
  return pins;
}

export function platformCredentials(loaded: readonly PlatformCredential[]): PlatformCredentials {
  const credentials: PlatformCredentials = { fireblocks: null, privy: null };
  for (const { credential, key } of loaded) {
    switch (credential.provider) {
      case "fireblocks":
        credentials.fireblocks = { credential, key };
        break;
      case "privy":
        credentials.privy = { credential, key };
        break;
      default: {
        const unreachable: never = credential;
        return unreachable;
      }
    }
  }
  return credentials;
}

export function isRetryablePlatformRead(error: unknown): boolean {
  return error instanceof CredentialStoreError && error.failure === "unavailable";
}

async function loadPinned(
  provider: SafeProxyProvider,
  pin: PinnedSecretVersion,
  read: PinnedSecretReader,
  signal: AbortSignal
): Promise<PlatformCredential> {
  const access = await read(pin, signal);
  switch (access.kind) {
    case "unreadable":
      throw new Error(`platform credential unreadable: ${provider} version ${pin.version}`);
    case "readable": {
      const credential = platformCredentialFromPayload(provider, access.payload);
      if (credential === null) {
        throw new Error(`platform credential unusable: ${provider} version ${pin.version}`);
      }
      return { credential, key: { secretId: pin.secretId, version: pin.version } };
    }
    default: {
      const unreachable: never = access;
      return unreachable;
    }
  }
}

export async function loadPlatformCredentials(
  pins: PlatformPins,
  read: PinnedSecretReader,
  signal: AbortSignal
): Promise<PlatformCredentials> {
  const loaded = await Promise.all(
    SAFE_PROXY_PROVIDERS.flatMap((provider) => {
      const pin = pins[provider];
      return pin === null ? [] : [loadPinned(provider, pin, read, signal)];
    })
  );
  return platformCredentials(loaded);
}

async function checkPlatformCredential(
  credential: ProviderCredential,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<PlatformCheck> {
  const { host, target } = PLATFORM_CHECK[credential.provider];
  let answer: Response;
  try {
    answer = await fetchFn(`https://${host}${target}`, {
      method: "GET",
      headers: await authHeaders(credential, target, ""),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { kind: "unchecked", cause: "no answer" };
  }
  await answer.body?.cancel();
  if (answer.status === 401 || answer.status === 403) {
    return { kind: "refused", status: answer.status };
  }
  return answer.ok ? { kind: "accepted" } : { kind: "unchecked", cause: String(answer.status) };
}

export async function checkPlatformCredentials(
  credentials: PlatformCredentials,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<void> {
  const loaded = SAFE_PROXY_PROVIDERS.flatMap((provider) => {
    const platform = credentials[provider];
    return platform === null ? [] : [platform];
  });
  const checks = await Promise.all(
    loaded.map(async ({ credential, key }) => ({
      provider: credential.provider,
      version: key?.version ?? null,
      check: await checkPlatformCredential(credential, timeoutMs, fetchFn),
    }))
  );
  for (const { provider, version, check } of checks) {
    switch (check.kind) {
      case "accepted":
        logger.info(
          { severity: "INFO", provider, credential_version: version },
          "sdp_safe_proxy_platform_credential_accepted"
        );
        break;
      case "refused":
        throw new Error(
          `platform credential refused: ${provider} version ${version} answered ${check.status}`
        );
      case "unchecked":
        logger.warn(
          { severity: "WARNING", provider, credential_version: version, cause: check.cause },
          "sdp_safe_proxy_platform_credential_unchecked"
        );
        break;
      default: {
        const unreachable: never = check;
        return unreachable;
      }
    }
  }
}
