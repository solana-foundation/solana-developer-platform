import type { DefinedCustodyProvider } from "@sdp/custody/client";
import { SigningError } from "@sdp/custody/signing";
import { assertLocalCustodyAllowed } from "@/services/adapters/signing";
import type { Env } from "@/types/env";
import type { CustodyAccess } from "./custody-sender";

/**
 * The deployment's own signing key, the only key a `local` wallet signs with. It exists only in a
 * local deployment, and is checked for that before it is read.
 */
export function managedLocalCredential(env: Env): Extract<CustodyAccess, { provider: "local" }> {
  assertLocalCustodyAllowed(env);
  const privateKeyBase58 = env.CUSTODY_PRIVATE_KEY;
  if (!privateKeyBase58) {
    throw new SigningError(
      "Local signing key not configured: CUSTODY_PRIVATE_KEY",
      "PROVIDER_NOT_CONFIGURED"
    );
  }
  return { provider: "local", privateKeyBase58 };
}

/** The deployment's own credential for a provider SDP's client serves. Safe Proxy holds Privy's and Fireblocks'. */
export function managedAccess(
  env: Env,
  provider: DefinedCustodyProvider,
  organizationId: string
): CustodyAccess {
  switch (provider) {
    case "fireblocks":
    case "privy":
      return { provider, credential: { mode: "managed" }, organizationId };
    case "local":
      return managedLocalCredential(env);
    default: {
      const unhandled: never = provider;
      throw new Error(`Unhandled managed custody provider: ${String(unhandled)}`);
    }
  }
}
