import type { DefinedCustodyProvider } from "@sdp/custody/registry";
import { normalizePem } from "@sdp/custody/shared/common";
import { SigningError } from "@sdp/custody/signing";
import { assertLocalSigningAllowed } from "@/services/adapters/signing";
import type { Env } from "@/types/env";
import type { CustodySenderCredential } from "./custody-sender";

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

export function managedPrivyCredential(
  env: Env
): Extract<CustodySenderCredential, { provider: "privy" }> {
  const appId = env.PRIVY_APP_ID;
  const appSecret = env.PRIVY_APP_SECRET;
  if (!appId || !appSecret) {
    throw new SigningError(
      "Privy environment variables not configured: PRIVY_APP_ID, PRIVY_APP_SECRET",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  return { provider: "privy", appId, appSecret };
}

/** The deployment's own credential for a provider SDP's client serves. */
export function managedSenderCredential(
  env: Env,
  provider: DefinedCustodyProvider
): CustodySenderCredential {
  switch (provider) {
    case "fireblocks":
      return managedFireblocksCredential(env);
    case "local":
      return managedLocalCredential(env);
    case "privy":
      return managedPrivyCredential(env);
    default: {
      const unhandled: never = provider;
      throw new Error(`Unhandled managed custody provider: ${String(unhandled)}`);
    }
  }
}
